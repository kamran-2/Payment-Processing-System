import { Request, Response, NextFunction } from 'express';
import { getRedisClient } from '../config/redis';
import { prisma } from '../config/database';
import { logger } from '../utils/logger';
import { IdempotencyEntry } from '../utils/types';
import { env } from '../config/env';

const IDEMPOTENCY_PREFIX = 'idempotency:';

/**
 * Idempotency middleware.
 *
 * Layer 1 — Redis:  fast cache, 24h TTL
 * Layer 2 — DB:     durable fallback when Redis misses (e.g. after restart/TTL expiry)
 * Layer 3 — Service: DB-level guard in createPayment (prevents duplicate rows)
 *
 * Records are immutable: once stored they are never overwritten, so the original
 * response is always replayed regardless of how many retries occur.
 */
export function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const rawKey = req.headers['idempotency-key'];
  const idempotencyKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;

  if (!idempotencyKey) {
    res.status(400).json({
      success: false,
      error: {
        message: 'Idempotency-Key header is required',
        code: 'MISSING_IDEMPOTENCY_KEY',
      },
    });
    return;
  }

  const redis = getRedisClient();
  const cacheKey = `${IDEMPOTENCY_PREFIX}${idempotencyKey}`;

  (async () => {
    try {
      // ── Layer 1: Redis ────────────────────────────────────────────────────────
      const cached = await redis.get(cacheKey);

      if (cached) {
        const entry = JSON.parse(cached) as IdempotencyEntry;
        logger.info('Idempotency cache hit (Redis)', { idempotencyKey, statusCode: entry.statusCode });
        res.set('Idempotency-Replayed', 'true');
        res.status(entry.statusCode).json(entry.body);
        return;
      }

      // ── Layer 2: DB fallback ─────────────────────────────────────────────────
      const dbRecord = await prisma.idempotencyRecord.findUnique({
        where: { key: idempotencyKey },
      });

      if (dbRecord && dbRecord.expiresAt > new Date()) {
        const entry: IdempotencyEntry = {
          statusCode: dbRecord.statusCode,
          body: dbRecord.response,
        };

        logger.info('Idempotency cache hit (DB fallback)', { idempotencyKey, statusCode: entry.statusCode });

        // Restore the record to Redis so subsequent requests are fast again
        redis.set(cacheKey, JSON.stringify(entry), 'EX', env.IDEMPOTENCY_TTL_SECONDS).catch((err: Error) => {
          logger.error('Failed to restore idempotency key to Redis', { idempotencyKey, error: err.message });
        });

        res.set('Idempotency-Replayed', 'true');
        res.status(entry.statusCode).json(entry.body);
        return;
      }

      // ── Layer 3: Truly new request — intercept res.json to capture response ──
      const originalJson = res.json.bind(res);

      res.json = function (body: unknown): Response {
        res.json = originalJson;

        const statusCode = res.statusCode;

        if (statusCode >= 200 && statusCode < 300) {
          const entry: IdempotencyEntry = { statusCode, body };
          const ttlSeconds = env.IDEMPOTENCY_TTL_SECONDS;
          const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

          // Store in Redis (fire and forget)
          redis.set(cacheKey, JSON.stringify(entry), 'EX', ttlSeconds).catch((err: Error) => {
            logger.error('Failed to store idempotency key in Redis', { idempotencyKey, error: err.message });
          });

          // Store in DB — create only, never update (records are immutable)
          prisma.idempotencyRecord.upsert({
            where: { key: idempotencyKey },
            create: {
              key: idempotencyKey,
              response: body as import('@prisma/client').Prisma.InputJsonValue,
              statusCode,
              expiresAt,
            },
            update: {}, // intentional no-op: first write wins
          }).catch((err: Error) => {
            logger.error('Failed to store idempotency record in DB', { idempotencyKey, error: err.message });
          });
        }

        return originalJson(body);
      };

      next();
    } catch (error) {
      logger.error('Idempotency middleware error', {
        error: error instanceof Error ? error.message : 'Unknown error',
        idempotencyKey,
      });
      next(error);
    }
  })();
}
