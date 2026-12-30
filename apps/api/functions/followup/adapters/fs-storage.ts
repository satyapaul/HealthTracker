/**
 * Local filesystem S3Port (Stage 1 real stack). presignPut returns a URL on the
 * API's own origin (`PUT <PUBLIC_BASE_URL>/local-storage/<key>`); objects live
 * under STORAGE_DIR. The real S3 adapter is Stage 2.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  PresignedDownload,
  PresignedUpload,
  PresignGetOptions,
  S3Port,
} from '../ports/storage';
export const LOCAL_STORAGE_PREFIX = '/local-storage/';
/** Signed, expiring, read-only file route (clean files only). */
export const LOCAL_FILES_PREFIX = '/local-files/view';
/** Per-process fallback secret; set LOCAL_FILE_SIGNING_SECRET to survive restarts. */
const PROCESS_SECRET = crypto.randomBytes(32).toString('hex');
export function localSigningSecret(env: NodeJS.ProcessEnv = process.env): string {
  const s = env.LOCAL_FILE_SIGNING_SECRET;
  return s && s.length >= 16 ? s : PROCESS_SECRET;
}
export interface LocalFileClaims {
  key: string;
  contentType: string;
  filename: string;
  disposition: 'inline' | 'attachment';
  exp: number; // epoch seconds
}
function signClaims(secret: string, c: LocalFileClaims): string {
  const payload = [c.key, c.contentType, c.filename, c.disposition, String(c.exp)].join('\n');
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}
/** Build the query string carrying the claims plus their HMAC. */
export function signLocalFileQuery(secret: string, c: LocalFileClaims): string {
  const q = new URLSearchParams({
    k: c.key,
    ct: c.contentType,
    fn: c.filename,
    d: c.disposition,
    exp: String(c.exp),
    sig: signClaims(secret, c),
  });
  return q.toString();
}
export type LocalFileVerdict =
  | { ok: true; claims: LocalFileClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };
/** Verify a signed local-file query: constant-time HMAC compare, then expiry. */
export function verifyLocalFileQuery(
  secret: string,
  params: URLSearchParams,
  nowMs: number
): LocalFileVerdict {
  const key = params.get('k');
  const contentType = params.get('ct');
  const filename = params.get('fn');
  const disposition = params.get('d');
  const exp = Number(params.get('exp'));
  const sig = params.get('sig');
  if (
    !key ||
    !contentType ||
    !filename ||
    !sig ||
    (disposition !== 'inline' && disposition !== 'attachment') ||
    !Number.isInteger(exp)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  const claims: LocalFileClaims = { key, contentType, filename, disposition, exp };
  const expected = Buffer.from(signClaims(secret, claims));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'bad_signature' };
  }
  if (nowMs >= exp * 1000) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}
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
  /** HMAC secret for signed view URLs (default: localSigningSecret()). */
  signingSecret?: string;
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
    async presignGet(objectKey: string, o: PresignGetOptions): Promise<PresignedDownload> {
      if (resolveObjectPath(opts.storageDir, objectKey) === null) {
        throw new Error('invalid object key');
      }
      const exp = Math.floor(now().getTime() / 1000) + o.ttlSeconds;
      const query = signLocalFileQuery(opts.signingSecret ?? localSigningSecret(), {
        key: objectKey,
        contentType: o.contentType,
        filename: o.filename,
        disposition: o.disposition,
        exp,
      });
      return {
        url: `${base}${LOCAL_FILES_PREFIX}?${query}`,
        expiresAt: new Date(exp * 1000).toISOString(),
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
