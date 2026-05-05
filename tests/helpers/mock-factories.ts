import { Payment, PaymentEvent, PaymentStatus, WebhookEvent } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { GatewayResult, WebhookPayload } from '../../src/utils/types';

let idCounter = 0;
function nextId(): string {
  return `test-id-${++idCounter}`;
}

export function resetIdCounter(): void {
  idCounter = 0;
}

export function createMockPayment(overrides: Partial<Payment> = {}): Payment {
  return {
    id: nextId(),
    idempotencyKey: `idem-key-${nextId()}`,
    amount: new Decimal('99.99'),
    currency: 'USD',
    status: PaymentStatus.PENDING,
    description: 'Test payment',
    customerId: 'cust_123',
    gatewayPaymentId: null,
    gatewayResponse: null,
    retryCount: 0,
    maxRetries: 3,
    nextRetryAt: null,
    errorMessage: null,
    metadata: null,
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    updatedAt: new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

export function createMockPaymentEvent(overrides: Partial<PaymentEvent> = {}): PaymentEvent {
  return {
    id: nextId(),
    paymentId: nextId(),
    eventType: 'payment.created',
    previousStatus: null,
    newStatus: PaymentStatus.PENDING,
    metadata: null,
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

export function createMockWebhookEvent(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: nextId(),
    paymentId: nextId(),
    eventId: `evt_${nextId()}`,
    eventType: 'payment.succeeded',
    payload: {},
    processed: false,
    processedAt: null,
    createdAt: new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

export function createMockGatewayResult(overrides: Partial<GatewayResult> = {}): GatewayResult {
  return {
    outcome: 'SUCCESS',
    gatewayPaymentId: 'gw_mock123',
    gatewayResponse: {
      transactionId: 'gw_mock123',
      status: 'approved',
      authCode: 'ABC123',
      timestamp: new Date().toISOString(),
    },
    durationMs: 500,
    ...overrides,
  };
}

export function createMockWebhookPayload(overrides: Partial<WebhookPayload> = {}): WebhookPayload {
  return {
    eventId: `evt_${nextId()}`,
    eventType: 'payment.succeeded',
    paymentId: nextId(),
    gatewayPaymentId: 'gw_mock123',
    status: 'succeeded',
    metadata: {},
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ─── Prisma Mock Helpers ─────────────────────────────────────────────────────

export type MockPrismaClient = {
  payment: {
    create: jest.Mock;
    findUnique: jest.Mock;
    findMany: jest.Mock;
    update: jest.Mock;
    count: jest.Mock;
  };
  paymentEvent: {
    create: jest.Mock;
    findMany: jest.Mock;
  };
  webhookEvent: {
    create: jest.Mock;
    findUnique: jest.Mock;
    update: jest.Mock;
  };
  idempotencyRecord: {
    upsert: jest.Mock;
    findUnique: jest.Mock;
  };
  $transaction: jest.Mock;
  $queryRaw: jest.Mock;
  $connect: jest.Mock;
  $disconnect: jest.Mock;
};

export function createMockPrisma(): MockPrismaClient {
  return {
    payment: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    paymentEvent: {
      create: jest.fn(),
      findMany: jest.fn(),
    },
    webhookEvent: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    idempotencyRecord: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $connect: jest.fn(),
    $disconnect: jest.fn(),
  };
}

export type MockRedisClient = {
  get: jest.Mock;
  set: jest.Mock;
  del: jest.Mock;
  eval: jest.Mock;
  ping: jest.Mock;
  quit: jest.Mock;
  on: jest.Mock;
};

export function createMockRedis(): MockRedisClient {
  return {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    eval: jest.fn(),
    ping: jest.fn().mockResolvedValue('PONG'),
    quit: jest.fn().mockResolvedValue('OK'),
    on: jest.fn().mockReturnThis(),
  };
}
