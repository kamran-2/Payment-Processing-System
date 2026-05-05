import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { webhookService } from '../services/webhook.service';

// ─── Validation Schemas ───────────────────────────────────────────────────────

export const webhookPayloadSchema = z.object({
  eventId: z.string().min(1).max(255),
  eventType: z.string().min(1).max(100),
  paymentId: z.string().optional(),
  gatewayPaymentId: z.string().optional(),
  status: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  timestamp: z.string().datetime({ message: 'timestamp must be a valid ISO 8601 date string' }),
});

// ─── Controller ───────────────────────────────────────────────────────────────

/**
 * POST /api/v1/webhooks/payment
 * Receive and process a webhook event from the payment gateway.
 */
export async function receiveWebhook(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const payload = req.body as z.infer<typeof webhookPayloadSchema>;
    const result = await webhookService.processWebhook(payload);

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
