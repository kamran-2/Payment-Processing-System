import { Payment, PaymentStatus, PrismaClient, Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../config/database';
import {
  InvalidStateTransitionError,
  PaymentNotFoundError,
  PaymentAlreadyProcessedError,
  LockAcquisitionError,
} from '../utils/errors';
import { logEvent, logger } from '../utils/logger';
import {
  CreatePaymentInput,
  PaymentResponse,
  ListPaymentsQuery,
  PaginatedResponse,
  isValidTransition,
} from '../utils/types';
import { lockService } from './lock.service';
import { gatewayService } from './gateway.service';
import { retryService, isRetriable } from './retry.service';
import { paymentQueue } from '../queues/payment.queue';
import { env } from '../config/env';

function toPaymentResponse(payment: Payment): PaymentResponse {
  return {
    id: payment.id,
    idempotencyKey: payment.idempotencyKey,
    amount: payment.amount.toString(),
    currency: payment.currency,
    status: payment.status,
    description: payment.description,
    customerId: payment.customerId,
    gatewayPaymentId: payment.gatewayPaymentId,
    gatewayResponse: payment.gatewayResponse,
    retryCount: payment.retryCount,
    maxRetries: payment.maxRetries,
    nextRetryAt: payment.nextRetryAt,
    errorMessage: payment.errorMessage,
    metadata: payment.metadata,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

export class PaymentService {
  private readonly db: PrismaClient;

  constructor(db?: PrismaClient) {
    this.db = db ?? prisma;
  }

  /**
   * Create a new payment and enqueue it for processing.
   * Returns existing payment if idempotency key already exists.
   */
  async createPayment(
    idempotencyKey: string,
    input: CreatePaymentInput,
  ): Promise<PaymentResponse> {
    // Check for existing payment with same idempotency key
    const existing = await this.db.payment.findUnique({
      where: { idempotencyKey },
    });

    if (existing) {
      logger.info('Returning idempotent payment response', {
        paymentId: existing.id,
        idempotencyKey,
      });
      return toPaymentResponse(existing);
    }

    const amountDecimal = new Decimal(input.amount);
    if (amountDecimal.isNaN() || amountDecimal.lte(0)) {
      throw new Error('Amount must be a positive decimal number');
    }

    const payment = await this.db.payment.create({
      data: {
        idempotencyKey,
        amount: amountDecimal.toFixed(2),
        currency: input.currency ?? 'USD',
        description: input.description,
        customerId: input.customerId,
        metadata: input.metadata as Prisma.InputJsonValue | undefined,
        maxRetries: input.maxRetries ?? env.DEFAULT_MAX_RETRIES,
        status: PaymentStatus.PENDING,
      },
    });

    // Log creation event
    await this.db.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType: 'payment.created',
        newStatus: PaymentStatus.PENDING,
        metadata: { idempotencyKey } as Prisma.InputJsonValue,
      },
    });

    logEvent.paymentCreated(payment.id, {
      idempotencyKey,
      amount: payment.amount.toString(),
      currency: payment.currency,
    });

    // Enqueue for processing
    await paymentQueue.addJob({ paymentId: payment.id });

    return toPaymentResponse(payment);
  }

  /**
   * Get a payment by ID.
   */
  async getPayment(id: string): Promise<PaymentResponse> {
    const payment = await this.db.payment.findUnique({ where: { id } });
    if (!payment) throw new PaymentNotFoundError(id);
    return toPaymentResponse(payment);
  }

  /**
   * List payments with optional filtering and pagination.
   */
  async listPayments(query: ListPaymentsQuery): Promise<PaginatedResponse<PaymentResponse>> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const where: Prisma.PaymentWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.customerId) where.customerId = query.customerId;

    const [total, payments] = await Promise.all([
      this.db.payment.count({ where }),
      this.db.payment.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
    ]);

    return {
      data: payments.map(toPaymentResponse),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Process a payment: acquire lock, call gateway, update state.
   * This is the core processing logic called by the BullMQ worker.
   */
  async processPayment(paymentId: string): Promise<PaymentResponse> {
    // Acquire distributed lock to prevent concurrent processing
    let lockHandle;
    try {
      lockHandle = await lockService.acquireLock(paymentId);
    } catch (err) {
      if (err instanceof LockAcquisitionError) throw err;
      throw err;
    }

    try {
      const payment = await this.db.payment.findUnique({ where: { id: paymentId } });
      if (!payment) throw new PaymentNotFoundError(paymentId);

      // Validate state transition: only PENDING or FAILED (retry) can be processed
      if (
        payment.status !== PaymentStatus.PENDING &&
        payment.status !== PaymentStatus.FAILED
      ) {
        if (payment.status === PaymentStatus.SUCCESS) {
          throw new PaymentAlreadyProcessedError(paymentId, payment.status);
        }
        if (payment.status === PaymentStatus.PROCESSING) {
          throw new LockAcquisitionError(paymentId);
        }
        throw new InvalidStateTransitionError(payment.status, PaymentStatus.PROCESSING);
      }

      // Transition to PROCESSING
      const processingPayment = await this.transitionStatus(
        payment,
        PaymentStatus.PROCESSING,
        'payment.processing_started',
      );

      // Call the external gateway
      let updatedPayment: Payment;
      try {
        const result = await gatewayService.chargePayment(paymentId);

        // SUCCESS: transition to SUCCESS
        updatedPayment = await this.db.payment.update({
          where: { id: paymentId },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: result.gatewayPaymentId,
            gatewayResponse: result.gatewayResponse as Prisma.InputJsonValue,
            errorMessage: null,
          },
        });

        await this.db.paymentEvent.create({
          data: {
            paymentId,
            eventType: 'payment.status_changed',
            previousStatus: PaymentStatus.PROCESSING,
            newStatus: PaymentStatus.SUCCESS,
            metadata: { gatewayPaymentId: result.gatewayPaymentId } as Prisma.InputJsonValue,
          },
        });

        logEvent.paymentStatusChanged(paymentId, PaymentStatus.PROCESSING, PaymentStatus.SUCCESS, {
          gatewayPaymentId: result.gatewayPaymentId,
        });
      } catch (error) {
        // Determine if retriable
        const canRetry = retryService.canRetry(
          processingPayment.retryCount,
          processingPayment.maxRetries,
          error,
        );

        if (canRetry) {
          const nextRetryAt = retryService.scheduleNextRetry({
            paymentId,
            attempt: processingPayment.retryCount,
            maxRetries: processingPayment.maxRetries,
          });

          updatedPayment = await this.db.payment.update({
            where: { id: paymentId },
            data: {
              status: PaymentStatus.FAILED,
              retryCount: { increment: 1 },
              nextRetryAt,
              errorMessage: error instanceof Error ? error.message : 'Unknown error',
            },
          });

          await this.db.paymentEvent.create({
            data: {
              paymentId,
              eventType: 'payment.status_changed',
              previousStatus: PaymentStatus.PROCESSING,
              newStatus: PaymentStatus.FAILED,
              metadata: {
                error: error instanceof Error ? error.message : 'Unknown error',
                retriable: true,
                nextRetryAt: nextRetryAt.toISOString(),
              } as Prisma.InputJsonValue,
            },
          });

          logEvent.paymentStatusChanged(paymentId, PaymentStatus.PROCESSING, PaymentStatus.FAILED, {
            error: error instanceof Error ? error.message : 'Unknown error',
            retriable: true,
            retryCount: updatedPayment.retryCount,
          });

          // Enqueue retry via BullMQ with delay
          const delayMs = nextRetryAt.getTime() - Date.now();
          await paymentQueue.addJob({ paymentId }, delayMs);
        } else {
          // Non-retriable or max retries exceeded: terminal FAILED
          updatedPayment = await this.db.payment.update({
            where: { id: paymentId },
            data: {
              status: PaymentStatus.FAILED,
              retryCount: isRetriable(error) ? { increment: 1 } : processingPayment.retryCount,
              nextRetryAt: null,
              errorMessage: error instanceof Error ? error.message : 'Unknown error',
            },
          });

          await this.db.paymentEvent.create({
            data: {
              paymentId,
              eventType: 'payment.status_changed',
              previousStatus: PaymentStatus.PROCESSING,
              newStatus: PaymentStatus.FAILED,
              metadata: {
                error: error instanceof Error ? error.message : 'Unknown error',
                retriable: false,
                terminal: true,
              } as Prisma.InputJsonValue,
            },
          });

          logEvent.paymentStatusChanged(paymentId, PaymentStatus.PROCESSING, PaymentStatus.FAILED, {
            error: error instanceof Error ? error.message : 'Unknown error',
            retriable: false,
            terminal: true,
          });
        }
      }

      return toPaymentResponse(updatedPayment!);
    } finally {
      await lockHandle.release();
    }
  }

  /**
   * Manually trigger a retry for a FAILED payment.
   */
  async retryPayment(paymentId: string): Promise<PaymentResponse> {
    const payment = await this.db.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new PaymentNotFoundError(paymentId);

    if (payment.status !== PaymentStatus.FAILED) {
      throw new InvalidStateTransitionError(payment.status, PaymentStatus.PROCESSING);
    }

    if (payment.retryCount >= payment.maxRetries) {
      throw new PaymentAlreadyProcessedError(paymentId, 'FAILED (max retries exceeded)');
    }

    // Enqueue immediately
    await paymentQueue.addJob({ paymentId }, 0);

    return toPaymentResponse(payment);
  }

  private async transitionStatus(
    payment: Payment,
    newStatus: PaymentStatus,
    eventType: string,
  ): Promise<Payment> {
    if (!isValidTransition(payment.status, newStatus)) {
      throw new InvalidStateTransitionError(payment.status, newStatus);
    }

    const updated = await this.db.payment.update({
      where: { id: payment.id },
      data: { status: newStatus },
    });

    await this.db.paymentEvent.create({
      data: {
        paymentId: payment.id,
        eventType,
        previousStatus: payment.status,
        newStatus,
      },
    });

    logEvent.paymentStatusChanged(payment.id, payment.status, newStatus);

    return updated;
  }
}

export const paymentService = new PaymentService();
