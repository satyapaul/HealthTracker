/**
 * Redis adapter for the auth RedisPort (ioredis). Replaces the not-wired stub.
 *
 * Backs session:{token}, oauth_state:{state}, oauth_pkce:{state}, otp_rate:
 * {phone} and otp_verify_rate:{challengeId} (LLD §5.1). Redis in production is
 * ElastiCache; locally it is the docker-compose `redis` service.
 *
 * Keys can embed a phone number (otp_rate:{phone}) — they are never logged.
 */
import { Redis } from 'ioredis';
import type { RedisPort } from '../ports/redis';

/**
 * Create a client from a URL (redis:// or rediss:// for TLS).
 *
 * The offline queue stays ENABLED (the ioredis default): commands issued right
 * after construction — i.e. the first request on a Lambda cold start — are held
 * until the connection handshake completes. Disabling it makes that first
 * command fail ("Stream isn't writeable"). Fail-fast against an unreachable
 * Redis comes from `maxRetriesPerRequest` + `connectTimeout` instead, so a bad
 * endpoint errors in seconds rather than hanging to the function timeout.
 */
export function createRedisClient(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });
}

/** Adapt an ioredis client to the auth RedisPort. */
export function makeIoRedisPort(client: Redis): RedisPort {
  return {
    get: (key) => client.get(key),
    async set(key, value, ttlSeconds) {
      // SET key value EX ttl — value and expiry are written atomically, so a
      // session can never exist without a TTL.
      await client.set(key, value, 'EX', ttlSeconds);
    },
    del: (key) => client.del(key),
    incr: (key) => client.incr(key),
    async expire(key, ttlSeconds) {
      await client.expire(key, ttlSeconds);
    },
  };
}
