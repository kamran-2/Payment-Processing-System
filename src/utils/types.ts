import { PaymentStatus } from '@prisma/client';

// ─── Payment Types ───────────────────────────────────────────────────────────

export interface CreatePaymentInput {
  amount: string; // Decimal string, e.g. "99.99"
  currency?: string;
  description?: string;
  customerId?: string;
  metadata?: Record<string, unknown>;
  maxRetries?: number;
}

export interface PaymentResponse {
  id: string;
  idempotencyKey: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  description?: string | null;
  customerId?: string | null;
  gatewayPaymentId?: string | null;
  gatewayResponse?: unknown;
  retryCount: number;
  maxRetries: number;
  nextRetryAt?: Date | null;
  errorMessage?: string | null;
  metadata?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListPaymentsQuery {
  status?: PaymentStatus;
  page?: number;
  limit?: number;
  customerId?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

// ─── Gateway Types ───────────────────────────────────────────────────────────

export type GatewayOutcome = 'SUCCESS' | 'DECLINED' | 'TIMEOUT' | 'SERVER_ERROR';

export interface GatewayResult {
  outcome: GatewayOutcome;
  gatewayPaymentId?: string;
  gatewayResponse: Record<string, unknown>;
  durationMs: number;
}

// ─── Webhook Types ───────────────────────────────────────────────────────────

export interface WebhookPayload {
  eventId: string;
  eventType: string;
  paymentId?: string;
  gatewayPaymentId?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  timestamp: string;
}

// ─── Queue Types ─────────────────────────────────────────────────────────────

export interface PaymentJobData {
  paymentId: string;
  attempt?: number;
}

// ─── State Machine ───────────────────────────────────────────────────────────

export const VALID_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  PENDING: ['PROCESSING'],
  PROCESSING: ['SUCCESS', 'FAILED'],
  FAILED: ['PROCESSING'], // Retry path
  SUCCESS: [], // Terminal
};

export function isValidTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}

// ─── Lock Types ───────────────────────────────────────────────────────────────

export interface LockHandle {
  token: string;
  resource: string;
  release: () => Promise<void>;
}

// ─── Idempotency Types ───────────────────────────────────────────────────────

export interface IdempotencyEntry {
  statusCode: number;
  body: unknown;
}
