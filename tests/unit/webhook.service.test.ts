import { PaymentStatus } from '@prisma/client';
import { WebhookService } from '../../src/services/webhook.service';
import {
  createMockPayment,
  createMockPrisma,
  createMockWebhookPayload,
  MockPrismaClient,
} from '../helpers/mock-factories';
import { WebhookDeduplicationError, PaymentNotFoundError } from '../../src/utils/errors';

describe('WebhookService', () => {
  let mockPrisma: MockPrismaClient;
  let service: WebhookService;

  beforeEach(() => {
    mockPrisma = createMockPrisma();
    service = new WebhookService(mockPrisma as never);
  });

  describe('processWebhook', () => {
    it('should throw WebhookDeduplicationError for duplicate event_id', async () => {
      const payload = createMockWebhookPayload({ eventId: 'evt_dup_001' });

      // Simulate existing webhook event in DB
      mockPrisma.webhookEvent.findUnique.mockResolvedValue({
        id: 'we_001',
        eventId: 'evt_dup_001',
        processed: true,
      });

      // The $transaction should pass through to the inner fn
      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      await expect(service.processWebhook(payload)).rejects.toThrow(WebhookDeduplicationError);
    });

    it('should process a new webhook event successfully with valid state transition', async () => {
      const payment = createMockPayment({
        id: 'pay_webhook_001',
        status: PaymentStatus.PROCESSING,
      });

      const payload = createMockWebhookPayload({
        eventId: 'evt_new_001',
        paymentId: payment.id,
        status: 'succeeded',
        eventType: 'payment.succeeded',
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue([{ id: payment.id, status: PaymentStatus.PROCESSING }]);
      mockPrisma.payment.update.mockResolvedValue({ ...payment, status: PaymentStatus.SUCCESS });
      mockPrisma.paymentEvent.create.mockResolvedValue({});
      mockPrisma.webhookEvent.update.mockResolvedValue({});

      const result = await service.processWebhook(payload);

      expect(result.processed).toBe(true);
      expect(result.duplicate).toBe(false);
      expect(mockPrisma.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: PaymentStatus.SUCCESS }),
        }),
      );
    });

    it('should reject invalid state transitions', async () => {
      const payment = createMockPayment({
        id: 'pay_webhook_002',
        status: PaymentStatus.SUCCESS, // Already terminal
      });

      const payload = createMockWebhookPayload({
        eventId: 'evt_invalid_002',
        paymentId: payment.id,
        status: 'failed', // SUCCESS → FAILED is invalid
        eventType: 'payment.failed',
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue([{ id: payment.id, status: PaymentStatus.SUCCESS }]);
      mockPrisma.webhookEvent.update.mockResolvedValue({});

      const result = await service.processWebhook(payload);

      // Should record the event but NOT apply the transition
      expect(result.processed).toBe(false);
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should handle webhook with no paymentId gracefully', async () => {
      const payload = createMockWebhookPayload({
        eventId: 'evt_nopay_003',
        eventType: 'system.ping',
        paymentId: undefined,
        status: undefined,
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.webhookEvent.update.mockResolvedValue({});

      const result = await service.processWebhook(payload);

      expect(result.processed).toBe(true);
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should throw PaymentNotFoundError when payment does not exist', async () => {
      const payload = createMockWebhookPayload({
        eventId: 'evt_404_004',
        paymentId: 'nonexistent-pay-id',
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue([]); // Empty result = not found

      await expect(service.processWebhook(payload)).rejects.toThrow(PaymentNotFoundError);
    });

    it('should record event but not update payment for unrecognized status', async () => {
      const payment = createMockPayment({
        id: 'pay_unknown_006',
        status: PaymentStatus.PROCESSING,
      });

      const payload = createMockWebhookPayload({
        eventId: 'evt_unknown_006',
        paymentId: payment.id,
        status: 'refunded', // Not in GATEWAY_STATUS_MAP
        eventType: 'payment.refunded',
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue([{ id: payment.id, status: PaymentStatus.PROCESSING }]);
      mockPrisma.webhookEvent.update.mockResolvedValue({});

      const result = await service.processWebhook(payload);

      expect(result.processed).toBe(true);
      expect(result.duplicate).toBe(false);
      // Unrecognized status → no payment update
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });

    it('should not update payment status when incoming status matches current status', async () => {
      const payment = createMockPayment({
        id: 'pay_same_005',
        status: PaymentStatus.SUCCESS,
      });

      const payload = createMockWebhookPayload({
        eventId: 'evt_same_005',
        paymentId: payment.id,
        status: 'succeeded', // Maps to SUCCESS, already SUCCESS
        eventType: 'payment.succeeded',
      });

      mockPrisma.$transaction.mockImplementation(async (fn: (tx: MockPrismaClient) => Promise<unknown>) => {
        return fn(mockPrisma);
      });

      mockPrisma.webhookEvent.findUnique.mockResolvedValue(null);
      mockPrisma.webhookEvent.create.mockResolvedValue({});
      mockPrisma.$queryRaw.mockResolvedValue([{ id: payment.id, status: PaymentStatus.SUCCESS }]);
      mockPrisma.webhookEvent.update.mockResolvedValue({});

      const result = await service.processWebhook(payload);

      expect(result.processed).toBe(true);
      // No update needed since status is already SUCCESS
      expect(mockPrisma.payment.update).not.toHaveBeenCalled();
    });
  });
});
