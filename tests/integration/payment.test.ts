/**
 * Integration tests for payment flows.
 *
 * These tests require a real PostgreSQL database.
 * They will be skipped if TEST_DATABASE_URL is not set.
 */

import { PrismaClient, PaymentStatus } from '@prisma/client';
import { PaymentService } from '../../src/services/payment.service';
import { gatewayService } from '../../src/services/gateway.service';
import { gatewayCircuitBreaker } from '../../src/services/circuit-breaker.service';
import { GatewayError, GatewayTimeoutError } from '../../src/utils/errors';

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL'];
const runIntegration = process.env['RUN_INTEGRATION_TESTS'] === 'true' && Boolean(TEST_DATABASE_URL);

// Skip unless both TEST_DATABASE_URL is set AND RUN_INTEGRATION_TESTS=true
const describeIntegration = runIntegration ? describe : describe.skip;

// Mock the BullMQ queue for integration tests (we don't need a real Redis for these)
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

jest.mock('../../src/services/lock.service', () => {
  const lockHandle = {
    token: 'integration-lock-token',
    resource: '',
    release: jest.fn().mockResolvedValue(undefined),
  };
  return {
    lockService: {
      acquireLock: jest.fn().mockImplementation((resource: string) => {
        lockHandle.resource = resource;
        return Promise.resolve(lockHandle);
      }),
    },
  };
});

describeIntegration('Payment Integration Tests', () => {
  let prisma: PrismaClient;
  let service: PaymentService;
  let mockGateway: jest.MockedObject<typeof gatewayService>;

  beforeAll(async () => {
    prisma = new PrismaClient({
      datasources: { db: { url: TEST_DATABASE_URL } },
    });
    await prisma.$connect();
    service = new PaymentService(prisma);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mockGateway = require('../../src/services/gateway.service').gatewayService;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // Clean up test data
    await prisma.paymentEvent.deleteMany();
    await prisma.webhookEvent.deleteMany();
    await prisma.idempotencyRecord.deleteMany();
    await prisma.payment.deleteMany();

    gatewayCircuitBreaker.reset();
  });

  describe('Full payment flow: PENDING → SUCCESS', () => {
    test('should create and process a payment successfully', async () => {
      const idempotencyKey = `integration-test-${Date.now()}`;

      // 1. Create payment
      const created = await service.createPayment(idempotencyKey, {
        amount: '100.00',
        currency: 'USD',
        description: 'Integration test payment',
      });

      expect(created.status).toBe(PaymentStatus.PENDING);
      expect(created.idempotencyKey).toBe(idempotencyKey);

      // 2. Mock gateway to return SUCCESS
      (mockGateway.chargePayment as jest.Mock).mockResolvedValueOnce({
        outcome: 'SUCCESS',
        gatewayPaymentId: 'gw_integration_001',
        gatewayResponse: { status: 'approved', authCode: 'ABC123' },
        durationMs: 200,
      });

      // 3. Process the payment
      const processed = await service.processPayment(created.id);

      expect(processed.status).toBe(PaymentStatus.SUCCESS);
      expect(processed.gatewayPaymentId).toBe('gw_integration_001');

      // 4. Verify events were recorded
      const events = await prisma.paymentEvent.findMany({
        where: { paymentId: created.id },
        orderBy: { createdAt: 'asc' },
      });

      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events.some((e) => e.eventType === 'payment.created')).toBe(true);
    });
  });

  describe('Full payment flow: failure → retry → exhausted → FAILED', () => {
    test('should exhaust retries and mark payment as terminal FAILED', async () => {
      const idempotencyKey = `integration-retry-${Date.now()}`;

      const created = await service.createPayment(idempotencyKey, {
        amount: '50.00',
        maxRetries: 2,
      });

      // Mock all gateway calls to fail with retriable error
      const retriableError = new GatewayError('gateway down', 'GATEWAY_ERROR', true);
      (mockGateway.chargePayment as jest.Mock).mockRejectedValue(retriableError);

      // First attempt: PENDING → FAILED (retryCount=1)
      const attempt1 = await service.processPayment(created.id);
      expect(attempt1.status).toBe(PaymentStatus.FAILED);
      expect(attempt1.retryCount).toBe(1);

      // Second attempt: FAILED → FAILED (retryCount=2)
      const attempt2 = await service.processPayment(created.id);
      expect(attempt2.status).toBe(PaymentStatus.FAILED);
      expect(attempt2.retryCount).toBe(2);

      // Third attempt: should exhaust retries (retryCount=2 >= maxRetries=2)
      const attempt3 = await service.processPayment(created.id);
      expect(attempt3.status).toBe(PaymentStatus.FAILED);
      expect(attempt3.nextRetryAt).toBeNull();
    });
  });

  describe('Idempotency', () => {
    test('should return same response for duplicate idempotency key', async () => {
      const idempotencyKey = `idem-integration-${Date.now()}`;
      const input = { amount: '75.00', currency: 'USD' };

      const first = await service.createPayment(idempotencyKey, input);
      const second = await service.createPayment(idempotencyKey, input);

      expect(first.id).toBe(second.id);
      expect(first.idempotencyKey).toBe(second.idempotencyKey);

      // Should not create a duplicate payment
      const count = await prisma.payment.count({
        where: { idempotencyKey },
      });
      expect(count).toBe(1);
    });
  });

  describe('Non-retriable failure', () => {
    test('should mark payment as FAILED immediately for non-retriable error', async () => {
      const idempotencyKey = `integration-declined-${Date.now()}`;

      const created = await service.createPayment(idempotencyKey, {
        amount: '200.00',
        maxRetries: 3,
      });

      // Mock a non-retriable error (card declined)
      const nonRetriableError = new GatewayError('card declined', 'CARD_DECLINED', false);
      (mockGateway.chargePayment as jest.Mock).mockRejectedValueOnce(nonRetriableError);

      const processed = await service.processPayment(created.id);

      // Should be FAILED with no retry scheduled
      expect(processed.status).toBe(PaymentStatus.FAILED);
      expect(processed.nextRetryAt).toBeNull();
    });
  });

  describe('Timeout handling', () => {
    test('should handle gateway timeout as retriable error', async () => {
      const idempotencyKey = `integration-timeout-${Date.now()}`;

      const created = await service.createPayment(idempotencyKey, {
        amount: '150.00',
        maxRetries: 3,
      });

      (mockGateway.chargePayment as jest.Mock).mockRejectedValueOnce(new GatewayTimeoutError());

      const processed = await service.processPayment(created.id);

      expect(processed.status).toBe(PaymentStatus.FAILED);
      expect(processed.nextRetryAt).not.toBeNull(); // Retry was scheduled
      expect(processed.retryCount).toBe(1);
    });
  });
});
