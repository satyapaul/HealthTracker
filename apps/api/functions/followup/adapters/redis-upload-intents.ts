/**
 * Redis-backed UploadIntentCache (ioredis). Key: `upload_intent:{objectKey}`
 * with a TTL; the value holds ids and the MIME type only (no clinical data).
 */
import type { Redis } from 'ioredis';
import type { UploadIntent, UploadIntentCache } from '../ports/storage';
const key = (objectKey: string): string => `upload_intent:${objectKey}`;
export function makeRedisUploadIntents(
  client: Pick<Redis, 'set' | 'get' | 'del'>
): UploadIntentCache {
  return {
    async put(objectKey, intent, ttlSeconds) {
      await client.set(key(objectKey), JSON.stringify(intent), 'EX', ttlSeconds);
    },
    async get(objectKey): Promise<UploadIntent | null> {
      const raw = await client.get(key(objectKey));
      return raw ? (JSON.parse(raw) as UploadIntent) : null;
    },
    async del(objectKey) {
      await client.del(key(objectKey));
    },
  };
}
