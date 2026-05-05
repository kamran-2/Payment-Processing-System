import { Router } from 'express';
import {
  createPayment,
  getPayment,
  listPayments,
  retryPayment,
  createPaymentSchema,
  listPaymentsSchema,
} from '../controllers/payment.controller';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { paymentCreationRateLimiter } from '../middleware/rate-limit';
import { validate } from '../middleware/validate';

const router = Router();

/**
 * @swagger
 * /api/v1/payments:
 *   post:
 *     summary: Create a new payment
 *     tags: [Payments]
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema:
 *           type: string
 *         description: Unique key to ensure idempotency
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreatePaymentInput'
 *     responses:
 *       201:
 *         description: Payment created successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaymentResponse'
 *       400:
 *         description: Missing Idempotency-Key header
 *       409:
 *         description: Lock acquisition failed or state conflict
 *       422:
 *         description: Validation error
 *       429:
 *         description: Rate limit exceeded
 */
router.post(
  '/',
  paymentCreationRateLimiter,
  idempotencyMiddleware,
  validate(createPaymentSchema),
  createPayment,
);

/**
 * @swagger
 * /api/v1/payments:
 *   get:
 *     summary: List all payments
 *     tags: [Payments]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [PENDING, PROCESSING, SUCCESS, FAILED]
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *       - in: query
 *         name: customerId
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Paginated list of payments
 */
router.get('/', validate(listPaymentsSchema, 'query'), listPayments);

/**
 * @swagger
 * /api/v1/payments/{id}:
 *   get:
 *     summary: Get a payment by ID
 *     tags: [Payments]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Payment details
 *       404:
 *         description: Payment not found
 */
router.get('/:id', getPayment);

/**
 * @swagger
 * /api/v1/payments/{id}/retry:
 *   post:
 *     summary: Manually retry a failed payment
 *     tags: [Payments]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Payment retry queued
 *       404:
 *         description: Payment not found
 *       409:
 *         description: Payment is not in a retryable state
 */
router.post('/:id/retry', retryPayment);

export default router;
