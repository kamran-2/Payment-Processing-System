import { Queue, JobsOptions } from 'bullmq';
import { getRedisClient } from '../config/redis';
import { PaymentJobData } from '../utils/types';
import { logger } from '../utils/logger';
import { env } from '../config/env';

export const PAYMENT_QUEUE_NAME = 'payment-processing';

let _paymentQueueInstance: Queue<PaymentJobData> | null = null;

function createPaymentQueue(): Queue<PaymentJobData> {
  const connection = getRedisClient();

  const queue = new Queue<PaymentJobData>(PAYMENT_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: env.DEFAULT_MAX_RETRIES + 1,
      backoff: {
        type: 'exponential',
        delay: 1000,
      },
      removeOnComplete: {
        age: 86400, // Keep completed jobs for 24h
        count: 1000,
      },
      removeOnFail: {
        age: 7 * 86400, // Keep failed jobs for 7 days
        count: 5000,
      },
    },
  });

  queue.on('error', (error: Error) => {
    logger.error('Payment queue error', { error: error.message });
  });

  return queue;
}

export class PaymentQueueService {
  private readonly queue: Queue<PaymentJobData>;

  constructor(queue?: Queue<PaymentJobData>) {
    this.queue = queue ?? getPaymentQueue();
  }

  async addJob(data: PaymentJobData, delayMs = 0): Promise<void> {
    const opts: JobsOptions = {};
    if (delayMs > 0) {
      opts.delay = delayMs;
    }

    await this.queue.add(`process-payment-${data.paymentId}`, data, opts);

    logger.info('Payment job enqueued', {
      paymentId: data.paymentId,
      delay: delayMs,
      queueName: PAYMENT_QUEUE_NAME,
    });
  }

  async getJobCounts() {
    return this.queue.getJobCounts();
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export function getPaymentQueue(): Queue<PaymentJobData> {
  if (!_paymentQueueInstance) {
    _paymentQueueInstance = createPaymentQueue();
  }
  return _paymentQueueInstance;
}

export const paymentQueue = new PaymentQueueService();
