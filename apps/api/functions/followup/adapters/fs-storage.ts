/**
 * Local filesystem S3Port (Stage 1 real stack). presignPut returns a URL on the
 * API's own origin (`PUT <PUBLIC_BASE_URL>/local-storage/<key>`); objects live
 * under STORAGE_DIR. The real S3 adapter is Stage 2.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PresignedUpload, S3Port } from '../ports/storage';
export const LOCAL_STORAGE_PREFIX = '/local-storage/';
/**
 * Resolve an object key to a path inside `dir`. Returns null when the key is
 * empty, absolute, or escapes the directory (path traversal).
 */
export function resolveObjectPath(dir: string, objectKey: string): string | null {
  if (objectKey === '' || objectKey.includes('\0') || path.isAbsolute(objectKey)) return null;
  const root = path.resolve(dir);
  const resolved = path.resolve(root, objectKey);
  return resolved.startsWith(root + path.sep) ? resolved : null;
}
export interface FsStorageOptions {
  storageDir: string;
  publicBaseUrl: string;
  ttlSeconds?: number;
  now?: () => Date;
}
export function makeFsS3(opts: FsStorageOptions): S3Port {
  const ttl = opts.ttlSeconds ?? 1800;
  const now = opts.now ?? (() => new Date());
  const base = opts.publicBaseUrl.replace(/\/+$/, '');
  return {
    async presignPut(objectKey: string): Promise<PresignedUpload> {
      if (resolveObjectPath(opts.storageDir, objectKey) === null) {
        throw new Error('invalid object key');
      }
      return {
        uploadUrl: `${base}${LOCAL_STORAGE_PREFIX}${objectKey.split('/').map(encodeURIComponent).join('/')}`,
        expiresAt: new Date(now().getTime() + ttl * 1000).toISOString(),
      };
    },
    async objectExists(objectKey: string): Promise<boolean> {
      const p = resolveObjectPath(opts.storageDir, objectKey);
      if (p === null) return false;
      try {
        return (await fs.promises.stat(p)).isFile();
      } catch {
        return false;
      }
    },
  };
}
