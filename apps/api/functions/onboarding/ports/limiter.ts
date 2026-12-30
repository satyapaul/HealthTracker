/**
 * Counter port for the per-user re-apply cap (Redis in real stacks).
 * `incrWithExpire` increments and sets the TTL atomically when the key has none.
 */
export interface CounterPort {
  incrWithExpire(key: string, ttlSeconds: number): Promise<number>;
}
