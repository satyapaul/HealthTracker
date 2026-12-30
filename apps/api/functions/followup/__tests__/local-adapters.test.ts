import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeFsS3, resolveObjectPath } from '../adapters/fs-storage';
import { makeRedisUploadIntents } from '../adapters/redis-upload-intents';
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-storage-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
describe('resolveObjectPath', () => {
  it('keeps keys inside the storage dir and rejects traversal', () => {
    expect(resolveObjectPath(dir, 'patients/p/rows/r/a.pdf')).toBe(
      path.join(dir, 'patients/p/rows/r/a.pdf')
    );
    expect(resolveObjectPath(dir, '../escape')).toBeNull();
    expect(resolveObjectPath(dir, 'a/../../escape')).toBeNull();
    expect(resolveObjectPath(dir, '/etc/passwd')).toBeNull();
    expect(resolveObjectPath(dir, '')).toBeNull();
  });
});
describe('makeFsS3', () => {
  const now = () => new Date('2026-09-01T00:00:00.000Z');
  it('presigns a URL on the public base and reports object existence', async () => {
    const s3 = makeFsS3({ storageDir: dir, publicBaseUrl: 'http://localhost:8098/', now });
    const res = await s3.presignPut('patients/p/rows/r/a.pdf', 'application/pdf', 100);
    expect(res.uploadUrl).toBe('http://localhost:8098/local-storage/patients/p/rows/r/a.pdf');
    expect(res.expiresAt).toBe('2026-09-01T00:30:00.000Z');
    expect(await s3.objectExists('patients/p/rows/r/a.pdf')).toBe(false);
    fs.mkdirSync(path.join(dir, 'patients/p/rows/r'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'patients/p/rows/r/a.pdf'), 'x');
    expect(await s3.objectExists('patients/p/rows/r/a.pdf')).toBe(true);
    expect(await s3.objectExists('../outside')).toBe(false);
  });
  it('refuses to presign a traversal key', async () => {
    const s3 = makeFsS3({ storageDir: dir, publicBaseUrl: 'http://x' });
    await expect(s3.presignPut('../x', 'application/pdf', 1)).rejects.toThrow();
  });
});
describe('makeRedisUploadIntents', () => {
  it('stores with TTL, reads back and deletes', async () => {
    const store = new Map<string, { v: string; ttl?: number }>();
    const client = {
      set: async (k: string, v: string, _ex: 'EX', ttl: number) => {
        store.set(k, { v, ttl });
        return 'OK';
      },
      get: async (k: string) => store.get(k)?.v ?? null,
      del: async (k: string) => (store.delete(k) ? 1 : 0),
    };
    const cache = makeRedisUploadIntents(client as never);
    const intent = {
      rowId: 'r',
      patientId: 'p',
      uploadedBy: 'u',
      mimeType: 'application/pdf',
      originalFilename: 'a.pdf',
    };
    await cache.put('k', intent, 60);
    expect(store.get('upload_intent:k')?.ttl).toBe(60);
    expect(await cache.get('k')).toEqual(intent);
    await cache.del('k');
    expect(await cache.get('k')).toBeNull();
  });
});
