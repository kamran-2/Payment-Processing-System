import { randomUUID } from 'crypto';
import { Redis } from 'ioredis';
import { getRedisClient } from '../config/redis';
import { LockAcquisitionError } from '../utils/errors';
import { logEvent } from '../utils/logger';
import { LockHandle } from '../utils/types';
import { env } from '../config/env';

// Lua script for atomic lock release: only release if the token matches
const RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class LockService {
  private readonly redis: Redis;
  private readonly defaultTtlMs: number;

  constructor(redis?: Redis, defaultTtlMs?: number) {
    this.redis = redis ?? getRedisClient();
    this.defaultTtlMs = defaultTtlMs ?? env.LOCK_TTL_MS;
  }

  getLockKey(paymentId: string): string {
    return `payment:lock:${paymentId}`;
  }

  /**
   * Attempt to acquire a distributed lock using SET NX PX.
   * Returns a LockHandle if acquired, or throws LockAcquisitionError if not.
   */
  async acquireLock(resource: string, ttlMs?: number): Promise<LockHandle> {
    const lockKey = this.getLockKey(resource);
    const lockToken = randomUUID();
    const ttl = ttlMs ?? this.defaultTtlMs;

    const result = await this.redis.set(lockKey, lockToken, 'PX', ttl, 'NX');

    if (result !== 'OK') {
      logEvent.lockFailed(resource, 'Lock already held by another process');
      throw new LockAcquisitionError(resource);
    }

    logEvent.lockAcquired(resource, lockToken);

    const handle: LockHandle = {
      token: lockToken,
      resource,
      release: async () => {
        await this.releaseLock(resource, lockToken);
      },
    };

    return handle;
  }

  /**
   * Release a distributed lock atomically using a Lua script.
   * Ensures only the lock owner can release it.
   */
  async releaseLock(resource: string, lockToken: string): Promise<boolean> {
    const lockKey = this.getLockKey(resource);

    const result = await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, lockToken);

    if (result === 1) {
      logEvent.lockReleased(resource, lockToken);
      return true;
    }

    logEvent.lockFailed(resource, 'Could not release lock: token mismatch or lock expired');
    return false;
  }

  /**
   * Check if a lock is currently held for a resource.
   */
  async isLocked(resource: string): Promise<boolean> {
    const lockKey = this.getLockKey(resource);
    const value = await this.redis.get(lockKey);
    return value !== null;
  }

  /**
   * Execute a function with an acquired lock, releasing it after completion.
   * Throws LockAcquisitionError if lock cannot be acquired.
   */
  async withLock<T>(
    resource: string,
    fn: () => Promise<T>,
    ttlMs?: number,
  ): Promise<T> {
    const handle = await this.acquireLock(resource, ttlMs);
    try {
      return await fn();
    } finally {
      await handle.release();
    }
  }
}

export const lockService = new LockService();
