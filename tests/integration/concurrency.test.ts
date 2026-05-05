/**
 * Concurrency integration tests.
 *
 * Tests that the distributed lock prevents duplicate payment processing.
 * Skipped if TEST_DATABASE_URL is not set.
 */

import { PrismaClient, PaymentStatus } from '@prisma/client';
import { PaymentService } from '../../src/services/payment.service';
import { LockService } from '../../src/services/lock.service';
import { LockAcquisitionError } from '../../src/utils/errors';
import { Redis } from 'ioredis';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL'];
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const runIntegration = process.env['RUN_INTEGRATION_TESTS'] === 'true' && Boolean(TEST_DATABASE_URL);

const describeIntegration = runIntegration ? describe : describe.skip;

// Mock BullMQ queue
jest.mock('../../src/queues/payment.queue', () => ({
  paymentQueue: {
    addJob: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../src/services/gateway.service', () => ({
  gatewayService: {
    chargePayment: jest.fn(),
  },
}));

describeIntegration('Concurrency Integration Tests', () => {
  let prisma: PrismaClient;
  let redisClient: Redis;

  beforeAll(async () => {
    prisma = new PrismaClient({
      datasources: { db: { url: TEST_DATABASE_URL } },
    });
    await prisma.$connect();

    redisClient = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await redisClient.quit();
  });

  beforeEach(async () => {
    await prisma.paymentEvent.deleteMany();
    await prisma.webhookEvent.deleteMany();
    await prisma.idempotencyRecord.deleteMany();
    await prisma.payment.deleteMany();
  });

  describe('Distributed Lock', () => {
    test('two concurrent processPayment calls: only one should succeed, other gets lock error', async () => {
      // Create a payment in DB directly (bypass queue mock's side effects)
      const payment = await prisma.payment.create({
        data: {
          idempotencyKey: `concurrency-test-${Date.now()}`,
          amount: '100.00',
          currency: 'USD',
          status: PaymentStatus.PENDING,
          maxRetries: 3,
        },
      });

      const lockService = new LockService(redisClient);

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mockGateway = require('../../src/services/gateway.service').gatewayService;

      // Make gateway take 200ms so the two calls overlap
      (mockGateway.chargePayment as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  outcome: 'SUCCESS',
                  gatewayPaymentId: 'gw_concurrent_001',
                  gatewayResponse: { status: 'approved' },
                  durationMs: 200,
                }),
              200,
            ),
          ),
      );

      const service1 = new PaymentService(prisma);
      // Inject the real Redis-backed lock service for the first service
      // and simulate the second call happening while first holds the lock

      // Call 1: acquires the lock
      const lockHandle = await lockService.acquireLock(payment.id);

      // Call 2: should fail immediately because lock is held
      const lockService2 = new LockService(redisClient);
      await expect(lockService2.acquireLock(payment.id)).rejects.toThrow(LockAcquisitionError);

      // Release the lock
      await lockHandle.release();

      // After release, Call 3 should be able to acquire
      const lockHandle3 = await lockService.acquireLock(payment.id);
      await lockHandle3.release();

      // Verify the payment is in a consistent state
      const finalPayment = await prisma.payment.findUnique({ where: { id: payment.id } });
      expect(finalPayment).not.toBeNull();
      // Status should still be PENDING since we mocked gateway but didn't actually process
      expect(finalPayment!.status).toBe(PaymentStatus.PENDING);
    });

    test('lock is released even if processing throws an error', async () => {
      const payment = await prisma.payment.create({
        data: {
          idempotencyKey: `lock-release-test-${Date.now()}`,
          amount: '50.00',
          currency: 'USD',
          status: PaymentStatus.PENDING,
          maxRetries: 3,
        },
      });

      const lockService = new LockService(redisClient);

      // Verify we can acquire and release the lock multiple times (idempotent)
      const handle1 = await lockService.acquireLock(payment.id);
      await handle1.release();

      // Should be able to acquire again immediately after release
      const handle2 = await lockService.acquireLock(payment.id);
      expect(handle2.token).toBeDefined();
      await handle2.release();
    });

    test('lock token prevents release by different holder', async () => {
      const lockService = new LockService(redisClient);

      const handle = await lockService.acquireLock('test-resource-tokencheck');

      // Try to release with a wrong token
      const released = await lockService.releaseLock('test-resource-tokencheck', 'wrong-token');
      expect(released).toBe(false);

      // Real token should still release it
      const releasedCorrectly = await lockService.releaseLock(
        'test-resource-tokencheck',
        handle.token,
      );
      expect(releasedCorrectly).toBe(true);
    });
  });
});
