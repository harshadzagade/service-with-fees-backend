import { randomUUID } from 'crypto';
import * as path from 'path';

export function getUploadsDirectory(): string {
  return path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

export function isValidDocument(fileName: unknown, fileType: unknown): fileName is string {
  if (typeof fileName !== 'string' || typeof fileType !== 'string') return false;
  const extension = fileName.toLowerCase().match(/\.[^.]+$/)?.[0];
  return !!extension && DOCUMENT_TYPES[extension] === fileType;
}

export interface LocalUploadResponse {
  uploadUrl: string; // The URL to PUT the file data to
  fileUrl: string;   // The document URL on this server
  storage: 'local';
}

export function getLocalUploadUrls(
  fileName: string,
  publicBaseUrl = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`
): LocalUploadResponse {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  const uniqueFileName = `${randomUUID()}_${safeName}`;

  const baseUrl = publicBaseUrl.replace(/\/+$/, '');
  const uploadUrl = `${baseUrl}/api/public/upload-local?fileName=${encodeURIComponent(uniqueFileName)}`;
  // This is the static URL to access the uploaded file
  const fileUrl = `${baseUrl}/uploads/${encodeURIComponent(uniqueFileName)}`;

  return {
    uploadUrl,
    fileUrl,
    storage: 'local',
  };
}
