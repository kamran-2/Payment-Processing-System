import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { paymentService } from '../services/payment.service';
import { PaymentStatus } from '@prisma/client';

// ─── Validation Schemas ───────────────────────────────────────────────────────

export const createPaymentSchema = z.object({
  amount: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, 'Amount must be a positive decimal with at most 2 decimal places')
    .refine((v) => parseFloat(v) > 0, 'Amount must be greater than 0'),
  currency: z
    .string()
    .length(3)
    .toUpperCase()
    .default('USD'),
  description: z.string().max(500).optional(),
  customerId: z.string().max(100).optional(),
  metadata: z.record(z.unknown()).optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
});

export const listPaymentsSchema = z.object({
  status: z.nativeEnum(PaymentStatus).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  customerId: z.string().optional(),
});

// ─── Controller ───────────────────────────────────────────────────────────────

/**
 * POST /api/v1/payments
 * Create a new payment.
 */
export async function createPayment(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const idempotencyKey = req.headers['idempotency-key'] as string;
    const body = req.body as z.infer<typeof createPaymentSchema>;

    const payment = await paymentService.createPayment(idempotencyKey, body);

    res.status(201).json({
      success: true,
      data: payment,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/payments/:id
 * Get a payment by ID.
 */
export async function getPayment(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { id } = req.params;
    const payment = await paymentService.getPayment(id);

    res.status(200).json({
      success: true,
      data: payment,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/payments
 * List payments with pagination and optional status filter.
 */
export async function listPayments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = req.query as unknown as z.infer<typeof listPaymentsSchema>;
    const result = await paymentService.listPayments(query);

    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/payments/:id/retry
 * Manually trigger a retry for a failed payment.
 */
export async function retryPayment(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { id } = req.params;
    const payment = await paymentService.retryPayment(id);

    res.status(200).json({
      success: true,
      data: payment,
      message: 'Payment retry queued successfully',
    });
  } catch (error) {
    next(error);
  }
}
