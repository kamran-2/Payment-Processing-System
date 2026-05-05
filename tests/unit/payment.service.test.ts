import { PaymentStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { PaymentService } from '../../src/services/payment.service';
import {
  createMockPayment,
  createMockPrisma,
  MockPrismaClient,
} from '../helpers/mock-factories';
import {
  PaymentNotFoundError,
  PaymentAlreadyProcessedError,
  LockAcquisitionError,
  InvalidStateTransitionError,
} from '../../src/utils/errors';
import { gatewayCircuitBreaker } from '../../src/services/circuit-breaker.service';

// ─── Mocks ─────────────────────────────────────────────────────────────────────

jest.mock('../../src/config/database', () => ({
  prisma: {},
}));

jest.mock('../../src/queues/payment.queue', () => ({
  paymentQueue: {
    addJob: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../src/services/lock.service', () => ({
  lockService: {
    acquireLock: jest.fn(),
    releaseLock: jest.fn(),
  },
}));

jest.mock('../../src/services/gateway.service', () => ({
  gatewayService: {
    chargePayment: jest.fn(),
  },
}));

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('PaymentService', () => {
  let mockPrisma: MockPrismaClient;
  let service: PaymentService;
  let mockLockService: { acquireLock: jest.Mock };
  let mockGatewayService: { chargePayment: jest.Mock };
  let mockPaymentQueue: { addJob: jest.Mock };

  beforeEach(() => {
    mockPrisma = createMockPrisma();
    service = new PaymentService(mockPrisma as never);

    // Get module-level mocks
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mockLockService = require('../../src/services/lock.service').lockService;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mockGatewayService = require('../../src/services/gateway.service').gatewayService;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mockPaymentQueue = require('../../src/queues/payment.queue').paymentQueue;

    gatewayCircuitBreaker.reset();
  });

  // ─── createPayment ────────────────────────────────────────────────────────────

  describe('createPayment', () => {
    it('should create a new payment and enqueue it', async () => {
      const mockPayment = createMockPayment({ status: PaymentStatus.PENDING });
      mockPrisma.payment.findUnique.mockResolvedValue(null);
      mockPrisma.payment.create.mockResolvedValue(mockPayment);
      mockPrisma.paymentEvent.create.mockResolvedValue({});

      const result = await service.createPayment('idem-key-1', {
        amount: '99.99',
        currency: 'USD',
        description: 'Test payment',
      });

      expect(result.status).toBe(PaymentStatus.PENDING);
      expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
      expect(mockPaymentQueue.addJob).toHaveBeenCalledWith({ paymentId: mockPayment.id });
    });

    it('should return the existing payment on duplicate idempotency key', async () => {
      const existingPayment = createMockPayment({
        status: PaymentStatus.SUCCESS,
        idempotencyKey: 'dup-key',
      });
      mockPrisma.payment.findUnique.mockResolvedValue(existingPayment);

      const result = await service.createPayment('dup-key', { amount: '50.00' });

      expect(result.id).toBe(existingPayment.id);
      expect(result.status).toBe(PaymentStatus.SUCCESS);
      expect(mockPrisma.payment.create).not.toHaveBeenCalled();
      expect(mockPaymentQueue.addJob).not.toHaveBeenCalled();
    });

    it('should throw if amount is negative', async () => {
      mockPrisma.payment.findUnique.mockResolvedValue(null);

      await expect(
        service.createPayment('key-1', { amount: '-10.00' }),
      ).rejects.toThrow('Amount must be a positive decimal number');
    });
  });

  // ─── getPayment ────────────────────────────────────────────────────────────────

  describe('getPayment', () => {
    it('should return the payment when found', async () => {
      const mockPayment = createMockPayment();
      mockPrisma.payment.findUnique.mockResolvedValue(mockPayment);

      const result = await service.getPayment(mockPayment.id);
      expect(result.id).toBe(mockPayment.id);
    });

    it('should throw PaymentNotFoundError when not found', async () => {
      mockPrisma.payment.findUnique.mockResolvedValue(null);

      await expect(service.getPayment('nonexistent')).rejects.toThrow(PaymentNotFoundError);
    });
  });

  // ─── processPayment ───────────────────────────────────────────────────────────

  describe('processPayment', () => {
    const lockHandle = {
      token: 'lock-token',
      resource: 'pay_001',
      release: jest.fn().mockResolvedValue(undefined),
    };

    beforeEach(() => {
      mockLockService.acquireLock.mockResolvedValue(lockHandle);
      lockHandle.release.mockResolvedValue(undefined);
    });

    it('should transition PENDING → PROCESSING → SUCCESS on gateway success', async () => {
      const pendingPayment = createMockPayment({
        id: 'pay_001',
        status: PaymentStatus.PENDING,
      });
      const processingPayment = { ...pendingPayment, status: PaymentStatus.PROCESSING };
      const successPayment = {
        ...pendingPayment,
        status: PaymentStatus.SUCCESS,
        gatewayPaymentId: 'gw_abc',
      };

      mockPrisma.payment.findUnique.mockResolvedValue(pendingPayment);
      mockPrisma.payment.update
        .mockResolvedValueOnce(processingPayment) // PENDING → PROCESSING
        .mockResolvedValueOnce(successPayment);   // PROCESSING → SUCCESS
      mockPrisma.paymentEvent.create.mockResolvedValue({});

      mockGatewayService.chargePayment.mockResolvedValue({
        outcome: 'SUCCESS',
        gatewayPaymentId: 'gw_abc',
        gatewayResponse: { status: 'approved' },
        durationMs: 200,
      });

      const result = await service.processPayment('pay_001');

      expect(result.status).toBe(PaymentStatus.SUCCESS);
      expect(lockHandle.release).toHaveBeenCalledTimes(1);
    });

    it('should schedule a retry on retriable gateway failure', async () => {
      const pendingPayment = createMockPayment({
        id: 'pay_002',
        status: PaymentStatus.PENDING,
        retryCount: 0,
        maxRetries: 3,
      });
      const processingPayment = { ...pendingPayment, status: PaymentStatus.PROCESSING };
      const failedPayment = {
        ...pendingPayment,
        status: PaymentStatus.FAILED,
        retryCount: 1,
        nextRetryAt: new Date(Date.now() + 2000),
      };

      mockPrisma.payment.findUnique.mockResolvedValue(pendingPayment);
      mockPrisma.payment.update
        .mockResolvedValueOnce(processingPayment)
        .mockResolvedValueOnce(failedPayment);
      mockPrisma.paymentEvent.create.mockResolvedValue({});

      const { GatewayError } = await import('../../src/utils/errors');
      mockGatewayService.chargePayment.mockRejectedValue(
        new GatewayError('gateway error', 'GATEWAY_ERROR', true),
      );

      const result = await service.processPayment('pay_002');

      expect(result.status).toBe(PaymentStatus.FAILED);
      expect(result.retryCount).toBe(1);
      expect(mockPaymentQueue.addJob).toHaveBeenCalledWith(
        { paymentId: 'pay_002' },
        expect.any(Number),
      );
    });

    it('should mark payment as terminal FAILED when max retries exceeded', async () => {
      const failedPayment = createMockPayment({
        id: 'pay_003',
        status: PaymentStatus.FAILED,
        retryCount: 3,
        maxRetries: 3,
      });
      const processingPayment = { ...failedPayment, status: PaymentStatus.PROCESSING };
      const terminalFailed = {
        ...failedPayment,
        status: PaymentStatus.FAILED,
        nextRetryAt: null,
      };

      mockPrisma.payment.findUnique.mockResolvedValue(failedPayment);
      mockPrisma.payment.update
        .mockResolvedValueOnce(processingPayment)
        .mockResolvedValueOnce(terminalFailed);
      mockPrisma.paymentEvent.create.mockResolvedValue({});

      const { GatewayError } = await import('../../src/utils/errors');
      mockGatewayService.chargePayment.mockRejectedValue(
        new GatewayError('gateway error', 'GATEWAY_ERROR', true),
      );

      const result = await service.processPayment('pay_003');

      expect(result.status).toBe(PaymentStatus.FAILED);
      expect(result.nextRetryAt).toBeNull();
      // Should NOT enqueue another retry
      expect(mockPaymentQueue.addJob).not.toHaveBeenCalled();
    });

    it('should throw LockAcquisitionError when lock cannot be acquired', async () => {
      mockLockService.acquireLock.mockRejectedValue(new LockAcquisitionError('pay_004'));

      await expect(service.processPayment('pay_004')).rejects.toThrow(LockAcquisitionError);
    });

    it('should throw PaymentAlreadyProcessedError for SUCCESS payments', async () => {
      const successPayment = createMockPayment({
        id: 'pay_005',
        status: PaymentStatus.SUCCESS,
      });
      mockPrisma.payment.findUnique.mockResolvedValue(successPayment);

      await expect(service.processPayment('pay_005')).rejects.toThrow(PaymentAlreadyProcessedError);
      expect(lockHandle.release).toHaveBeenCalledTimes(1);
    });

    it('should release lock even when an error is thrown', async () => {
      const pendingPayment = createMockPayment({
        id: 'pay_006',
        status: PaymentStatus.PENDING,
      });
      mockPrisma.payment.findUnique.mockResolvedValue(pendingPayment);
      mockPrisma.payment.update.mockRejectedValue(new Error('DB error'));
      mockPrisma.paymentEvent.create.mockResolvedValue({});

      await expect(service.processPayment('pay_006')).rejects.toThrow('DB error');
      expect(lockHandle.release).toHaveBeenCalledTimes(1);
    });
  });

  // ─── retryPayment ─────────────────────────────────────────────────────────────

  describe('retryPayment', () => {
    it('should enqueue a retry for a FAILED payment', async () => {
      const failedPayment = createMockPayment({
        status: PaymentStatus.FAILED,
        retryCount: 1,
        maxRetries: 3,
      });
      mockPrisma.payment.findUnique.mockResolvedValue(failedPayment);

      await service.retryPayment(failedPayment.id);

      expect(mockPaymentQueue.addJob).toHaveBeenCalledWith(
        { paymentId: failedPayment.id },
        0,
      );
    });

    it('should throw InvalidStateTransitionError for non-FAILED payment', async () => {
      const successPayment = createMockPayment({ status: PaymentStatus.SUCCESS });
      mockPrisma.payment.findUnique.mockResolvedValue(successPayment);

      await expect(service.retryPayment(successPayment.id)).rejects.toThrow(InvalidStateTransitionError);
    });

    it('should throw PaymentAlreadyProcessedError when max retries exceeded', async () => {
      const exhaustedPayment = createMockPayment({
        status: PaymentStatus.FAILED,
        retryCount: 3,
        maxRetries: 3,
      });
      mockPrisma.payment.findUnique.mockResolvedValue(exhaustedPayment);

      await expect(service.retryPayment(exhaustedPayment.id)).rejects.toThrow(PaymentAlreadyProcessedError);
    });
  });

  // ─── listPayments ─────────────────────────────────────────────────────────────

  describe('listPayments', () => {
    it('should return paginated payments', async () => {
      const payments = [
        createMockPayment(),
        createMockPayment(),
      ];
      mockPrisma.payment.count.mockResolvedValue(2);
      mockPrisma.payment.findMany.mockResolvedValue(payments);

      const result = await service.listPayments({ page: 1, limit: 10 });

      expect(result.data).toHaveLength(2);
      expect(result.meta.total).toBe(2);
      expect(result.meta.totalPages).toBe(1);
    });

    it('should filter by status', async () => {
      mockPrisma.payment.count.mockResolvedValue(1);
      mockPrisma.payment.findMany.mockResolvedValue([
        createMockPayment({ status: PaymentStatus.SUCCESS }),
      ]);

      const result = await service.listPayments({ status: PaymentStatus.SUCCESS });

      expect(result.data[0].status).toBe(PaymentStatus.SUCCESS);
      expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: PaymentStatus.SUCCESS }),
        }),
      );
    });
  });
});
