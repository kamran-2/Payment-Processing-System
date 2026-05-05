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
 * 1. Checks Redis cache for idempotency key
 * 2. On cache hit: returns cached response with Idempotency-Replayed: true
 * 3. On cache miss: proceeds with request
 * 4. After response: stores in Redis (TTL 24h) and DB (for durability)
 */
export function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const idempotencyKey = req.headers['idempotency-key'] as string | undefined;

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

  // Check Redis first (async IIFE)
  (async () => {
    try {
      const cached = await redis.get(cacheKey);

      if (cached) {
        const entry = JSON.parse(cached) as IdempotencyEntry;
        logger.info('Idempotency cache hit', { idempotencyKey, statusCode: entry.statusCode });

        res.set('Idempotency-Replayed', 'true');
        res.status(entry.statusCode).json(entry.body);
        return;
      }

      // Cache miss: intercept res.json to capture the response
      const originalJson = res.json.bind(res);

      res.json = function (body: unknown): Response {
        // Restore original
        res.json = originalJson;

        const statusCode = res.statusCode;

        // Only cache successful responses (2xx)
        if (statusCode >= 200 && statusCode < 300) {
          const entry: IdempotencyEntry = { statusCode, body };
          const ttlSeconds = env.IDEMPOTENCY_TTL_SECONDS;

          // Store in Redis (fire and forget)
          redis.set(cacheKey, JSON.stringify(entry), 'EX', ttlSeconds).catch((err: Error) => {
            logger.error('Failed to store idempotency key in Redis', {
              idempotencyKey,
              error: err.message,
            });
          });

          // Store in DB for durability (fire and forget)
          const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
          prisma.idempotencyRecord.upsert({
            where: { key: idempotencyKey },
            create: {
              key: idempotencyKey,
              response: body as import('@prisma/client').Prisma.InputJsonValue,
              statusCode,
              expiresAt,
            },
            update: {
              response: body as import('@prisma/client').Prisma.InputJsonValue,
              statusCode,
              expiresAt,
            },
          }).catch((err: Error) => {
            logger.error('Failed to store idempotency record in DB', {
              idempotencyKey,
              error: err.message,
            });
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
