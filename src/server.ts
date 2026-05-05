import 'dotenv/config';
import { createApp } from './app';
import { env } from './config/env';
import { connectDatabase, disconnectDatabase } from './config/database';
import { disconnectRedis } from './config/redis';
import { startPaymentWorker, stopPaymentWorker } from './queues/payment.worker';
import { logger } from './utils/logger';

async function bootstrap(): Promise<void> {
  // Connect to database
  await connectDatabase();
  logger.info('Database connected');

  // Start BullMQ worker (in same process for this assignment)
  // NOTE: In production, the worker should run as a separate process/service
  startPaymentWorker();
  logger.info('Payment worker started');

  // Start HTTP server
  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`Payment Processing System started`, {
      port: env.PORT,
      environment: env.NODE_ENV,
      apiDocs: `http://localhost:${env.PORT}/api-docs`,
    });
  });

  // ─── Graceful Shutdown ──────────────────────────────────────────────────────
  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}, shutting down gracefully...`);

    // Stop accepting new connections
    server.close(async () => {
      try {
        await stopPaymentWorker();
        await disconnectDatabase();
        await disconnectRedis();
        logger.info('Graceful shutdown complete');
        process.exit(0);
      } catch (error) {
        logger.error('Error during shutdown', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        process.exit(1);
      }
    });

    // Force shutdown after 30 seconds
    setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 30000);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason: unknown) => {
    logger.error('Unhandled promise rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
    });
  });

  process.on('uncaughtException', (error: Error) => {
    logger.error('Uncaught exception', { error: error.message, stack: error.stack });
    process.exit(1);
  });
}

bootstrap().catch((error: unknown) => {
  console.error('Fatal: failed to start server', error);
  process.exit(1);
});
