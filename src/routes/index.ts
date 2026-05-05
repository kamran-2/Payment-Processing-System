import { Router, Request, Response } from 'express';
import paymentRoutes from './payment.routes';
import webhookRoutes from './webhook.routes';
import { prisma } from '../config/database';
import { getRedisClient } from '../config/redis';
import { logger } from '../utils/logger';
import { gatewayCircuitBreaker } from '../services/circuit-breaker.service';

const router = Router();

// ─── API v1 Routes ────────────────────────────────────────────────────────────

router.use('/api/v1/payments', paymentRoutes);
router.use('/api/v1/webhooks', webhookRoutes);

// ─── Health Check ─────────────────────────────────────────────────────────────

router.get('/health', async (_req: Request, res: Response) => {
  const health = {
    status: 'ok' as 'ok' | 'degraded' | 'error',
    timestamp: new Date().toISOString(),
    services: {
      database: 'unknown' as 'ok' | 'error',
      redis: 'unknown' as 'ok' | 'error',
    },
    circuitBreaker: gatewayCircuitBreaker.getStats(),
  };

  // Check database
  try {
    await prisma.$queryRaw`SELECT 1`;
    health.services.database = 'ok';
  } catch (error) {
    health.services.database = 'error';
    health.status = 'degraded';
    logger.error('Health check: database error', {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }

  // Check Redis
  try {
    const redis = getRedisClient();
    await redis.ping();
    health.services.redis = 'ok';
  } catch (error) {
    health.services.redis = 'error';
    health.status = 'degraded';
    logger.error('Health check: Redis error', {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }

  const statusCode = health.status === 'ok' ? 200 : 503;
  res.status(statusCode).json(health);
});

export default router;
