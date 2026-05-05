import { PaymentStatus, Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../config/database';
import {
  WebhookDeduplicationError,
  PaymentNotFoundError,
} from '../utils/errors';
import { logEvent, logger } from '../utils/logger';
import { WebhookPayload, isValidTransition } from '../utils/types';

export interface WebhookResult {
  processed: boolean;
  duplicate: boolean;
  paymentId?: string;
  message: string;
}

const GATEWAY_STATUS_MAP: Record<string, PaymentStatus | undefined> = {
  success: PaymentStatus.SUCCESS,
  succeeded: PaymentStatus.SUCCESS,
  approved: PaymentStatus.SUCCESS,
  captured: PaymentStatus.SUCCESS,
  declined: PaymentStatus.FAILED,
  failed: PaymentStatus.FAILED,
  cancelled: PaymentStatus.FAILED,
  canceled: PaymentStatus.FAILED,
};

export class WebhookService {
  private readonly db: PrismaClient;

  constructor(db?: PrismaClient) {
    this.db = db ?? prisma;
  }

  /**
   * Process an incoming webhook event.
   * Handles deduplication, out-of-order events, and DB transactions.
   */
  async processWebhook(payload: WebhookPayload): Promise<WebhookResult> {
    const { eventId, eventType, paymentId, status, gatewayPaymentId } = payload;

    logEvent.webhookReceived(eventId, eventType, paymentId);

    // Use a DB transaction with locking to prevent race conditions
    return this.db.$transaction(async (tx) => {
      // Check for duplicate event (unique constraint on event_id)
      const existingEvent = await tx.webhookEvent.findUnique({
        where: { eventId },
      });

      if (existingEvent) {
        logEvent.webhookDuplicate(eventId);
        throw new WebhookDeduplicationError(eventId);
      }

      // Record the webhook event first (idempotency)
      await tx.webhookEvent.create({
        data: {
          eventId,
          eventType,
          paymentId: paymentId ?? null,
          payload: payload as unknown as Prisma.InputJsonValue,
          processed: false,
        },
      });

      // If no paymentId, we can't process further
      if (!paymentId) {
        await tx.webhookEvent.update({
          where: { eventId },
          data: { processed: true, processedAt: new Date() },
        });

        logEvent.webhookProcessed(eventId, eventType, undefined);
        return {
          processed: true,
          duplicate: false,
          message: 'Webhook recorded (no payment ID)',
        };
      }

      // Lock the payment row for update (SELECT FOR UPDATE)
      const payments = await tx.$queryRaw<Array<{ id: string; status: PaymentStatus }>>`
        SELECT id, status FROM payments WHERE id = ${paymentId} FOR UPDATE NOWAIT
      `;

      if (payments.length === 0) {
        throw new PaymentNotFoundError(paymentId);
      }

      const payment = payments[0];

      // Determine the new status from the webhook payload
      let newStatus: PaymentStatus | undefined;
      if (status) {
        newStatus = GATEWAY_STATUS_MAP[status.toLowerCase()];
      }

      if (newStatus && newStatus !== payment.status) {
        // Validate state transition
        if (!isValidTransition(payment.status, newStatus)) {
          logger.warn('Webhook: invalid state transition, ignoring', {
            paymentId,
            currentStatus: payment.status,
            requestedStatus: newStatus,
            eventId,
          });

          // Record event but don't apply transition
          await tx.webhookEvent.update({
            where: { eventId },
            data: { processed: true, processedAt: new Date() },
          });

          return {
            processed: false,
            duplicate: false,
            paymentId,
            message: `Ignored: invalid transition ${payment.status} → ${newStatus}`,
          };
        }

        // Apply the state transition
        await tx.payment.update({
          where: { id: paymentId },
          data: {
            status: newStatus,
            gatewayPaymentId: gatewayPaymentId ?? undefined,
            errorMessage: newStatus === PaymentStatus.FAILED ? 'Payment failed via webhook' : null,
          },
        });

        // Log the state change event
        await tx.paymentEvent.create({
          data: {
            paymentId,
            eventType: 'webhook.status_update',
            previousStatus: payment.status,
            newStatus,
            metadata: {
              webhookEventId: eventId,
              webhookEventType: eventType,
              gatewayPaymentId: gatewayPaymentId ?? null,
            } as Prisma.InputJsonValue,
          },
        });

        logEvent.paymentStatusChanged(paymentId, payment.status, newStatus, {
          source: 'webhook',
          eventId,
        });
      }

      // Mark the webhook event as processed
      await tx.webhookEvent.update({
        where: { eventId },
        data: { processed: true, processedAt: new Date() },
      });

      logEvent.webhookProcessed(eventId, eventType, paymentId);

      return {
        processed: true,
        duplicate: false,
        paymentId,
        message: 'Webhook processed successfully',
      };
    });
  }
}

export const webhookService = new WebhookService();
