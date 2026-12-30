import type { DriveFileItem } from './htmlExporter';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

export class DriveApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
    this.code = code;
  }
}

export interface DuplicateScanResult {
  duplicates: DriveFileItem[][];
  totalScanned: number;
}

export interface DriveInsightsResult {
  storageQuota: {
    limit?: string;
    usage?: string;
    usageInDrive?: string;
    usageInDriveTrash?: string;
  } | null;
  user: {
    displayName?: string;
    emailAddress?: string;
    photoLink?: string;
  } | null;
  typeBreakdown: Record<string, { count: number; size: number }>;
  largestFiles: DriveFileItem[];
  totalFiles: number;
}

const isAuthFailure = (status: number, message: string) => {
  if (status === 401) return true;
  if (status === 403 && /invalid|credential|auth|unauthenticated|expired|insufficient/i.test(message)) {
    return true;
  }
  return /invalid authentication|invalid_grant|invalid credentials|unauthenticated/i.test(message);
};

async function driveFetch<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  if (!token || token === 'null' || token === 'undefined') {
    throw new DriveApiError(
      'Google authentication required. Please sign in to connect Google Drive.',
      401,
      'UNAUTHENTICATED'
    );
  }

  const res = await fetch(`${DRIVE_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    const message = data?.error?.message || `Google Drive request failed (${res.status}).`;
    if (isAuthFailure(res.status, message)) {
      throw new DriveApiError(
        'Your Google Drive session has expired. Please reconnect your account.',
        401,
        'UNAUTHENTICATED'
      );
    }
    throw new DriveApiError(message, res.status, 'DRIVE_API_ERROR');
  }

  return data as T;
}

async function listAllFiles(
  token: string,
  query: string,
  fields: string
): Promise<(DriveFileItem & { md5Checksum?: string })[]> {
  const allFiles: (DriveFileItem & { md5Checksum?: string })[] = [];
  let pageToken: string | undefined = undefined;

  do {
    const params = new URLSearchParams({
      pageSize: '1000',
      fields: `nextPageToken, files(${fields})`,
      q: query,
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }

    const data = await driveFetch<{
      nextPageToken?: string;
      files?: (DriveFileItem & { md5Checksum?: string })[];
    }>(`/files?${params.toString()}`, token);

    if (data?.files?.length) {
      allFiles.push(...data.files);
    }
    pageToken = data?.nextPageToken || undefined;
  } while (pageToken);

  return allFiles;
}

export async function scanDuplicateFiles(token: string): Promise<DuplicateScanResult> {
  const allFiles = await listAllFiles(
    token,
    "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
    'id, name, md5Checksum, size, createdTime'
  );

  const seen = new Map<string, DriveFileItem[]>();
  for (const file of allFiles) {
    if (!file.md5Checksum) continue;
    const list = seen.get(file.md5Checksum);
    if (list) {
      list.push(file);
    } else {
      seen.set(file.md5Checksum, [file]);
    }
  }

  const duplicates: DriveFileItem[][] = [];
  for (const files of seen.values()) {
    if (files.length > 1) {
      files.sort(
        (a, b) =>
          new Date(b.createdTime || 0).getTime() - new Date(a.createdTime || 0).getTime()
      );
      duplicates.push(files);
    }
  }

  return { duplicates, totalScanned: allFiles.length };
}

export async function fetchAllDriveFiles(token: string): Promise<DriveFileItem[]> {
  return listAllFiles(
    token,
    'trashed = false',
    'id, name, mimeType, parents, size, createdTime, modifiedTime, webViewLink, webContentLink, iconLink, thumbnailLink, description'
  );
}

export async function fetchDriveInsights(token: string): Promise<DriveInsightsResult> {
  const [about, allFiles] = await Promise.all([
    driveFetch<{ storageQuota?: DriveInsightsResult['storageQuota']; user?: DriveInsightsResult['user'] }>(
      '/about?fields=storageQuota,user',
      token
    ),
    listAllFiles(
      token,
      "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      'id, name, mimeType, size, createdTime, webViewLink, iconLink'
    ),
  ]);

  const typeBreakdown: Record<string, { count: number; size: number }> = {
    Images: { count: 0, size: 0 },
    Videos: { count: 0, size: 0 },
    Documents: { count: 0, size: 0 },
    Audio: { count: 0, size: 0 },
    Archives: { count: 0, size: 0 },
    Others: { count: 0, size: 0 },
  };

  for (const file of allFiles) {
    const mime = file.mimeType || '';
    const size = Number(file.size || 0);

    if (mime.includes('image/')) {
      typeBreakdown.Images.count++;
      typeBreakdown.Images.size += size;
    } else if (mime.includes('video/')) {
      typeBreakdown.Videos.count++;
      typeBreakdown.Videos.size += size;
    } else if (
      mime.includes('pdf') ||
      mime.includes('document') ||
      mime.includes('sheet') ||
      mime.includes('presentation') ||
      mime.includes('text/')
    ) {
      typeBreakdown.Documents.count++;
      typeBreakdown.Documents.size += size;
    } else if (mime.includes('audio/')) {
      typeBreakdown.Audio.count++;
      typeBreakdown.Audio.size += size;
    } else if (
      mime.includes('zip') ||
      mime.includes('compressed') ||
      mime.includes('tar') ||
      mime.includes('rar')
    ) {
      typeBreakdown.Archives.count++;
      typeBreakdown.Archives.size += size;
    } else {
      typeBreakdown.Others.count++;
      typeBreakdown.Others.size += size;
    }
  }

  const largestFiles = [...allFiles]
    .sort((a, b) => Number(b.size || 0) - Number(a.size || 0))
    .slice(0, 10);

  return {
    storageQuota: about?.storageQuota || null,
    user: about?.user || null,
    typeBreakdown,
    largestFiles,
    totalFiles: allFiles.length,
  };
}

export async function deleteDriveFiles(token: string, fileIds: string[]): Promise<void> {
  for (const fileId of fileIds) {
    await driveFetch<void>(`/files/${encodeURIComponent(fileId)}`, token, {
      method: 'DELETE',
    });
  }
}
