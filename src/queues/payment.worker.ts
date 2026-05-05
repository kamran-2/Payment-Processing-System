import { Worker, Job } from 'bullmq';
import { getRedisClient } from '../config/redis';
import { PaymentJobData } from '../utils/types';
import { logger } from '../utils/logger';
import { PAYMENT_QUEUE_NAME } from './payment.queue';

let workerInstance: Worker<PaymentJobData> | null = null;

// Lazily import paymentService to avoid circular dependencies
async function getPaymentService() {
  const { paymentService } = await import('../services/payment.service');
  return paymentService;
}

export function startPaymentWorker(): Worker<PaymentJobData> {
  if (workerInstance) {
    return workerInstance;
  }

  const connection = getRedisClient();

  workerInstance = new Worker<PaymentJobData>(
    PAYMENT_QUEUE_NAME,
    async (job: Job<PaymentJobData>) => {
      const { paymentId } = job.data;

      logger.info('Processing payment job', {
        jobId: job.id,
        paymentId,
        attemptsMade: job.attemptsMade,
      });

      const service = await getPaymentService();
      const result = await service.processPayment(paymentId);

      logger.info('Payment job completed', {
        jobId: job.id,
        paymentId,
        status: result.status,
      });

      return result;
    },
    {
      connection,
      concurrency: 5,
      limiter: {
        max: 10,
        duration: 1000,
      },
    },
  );

  workerInstance.on('completed', (job: Job<PaymentJobData>) => {
    logger.info('Payment job completed successfully', {
      jobId: job.id,
      paymentId: job.data.paymentId,
    });
  });

  workerInstance.on('failed', (job: Job<PaymentJobData> | undefined, error: Error) => {
    logger.error('Payment job failed', {
      jobId: job?.id,
      paymentId: job?.data.paymentId,
      error: error.message,
      attemptsMade: job?.attemptsMade,
    });
  });

  workerInstance.on('error', (error: Error) => {
    logger.error('Payment worker error', { error: error.message });
  });

  workerInstance.on('stalled', (jobId: string) => {
    logger.warn('Payment job stalled', { jobId });
  });

  logger.info('Payment worker started', { queue: PAYMENT_QUEUE_NAME });

  return workerInstance;
}

export async function stopPaymentWorker(): Promise<void> {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
    logger.info('Payment worker stopped');
  }
}
