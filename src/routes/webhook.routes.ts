import { Router } from 'express';
import { receiveWebhook, webhookPayloadSchema } from '../controllers/webhook.controller';
import { validate } from '../middleware/validate';

const router = Router();

/**
 * @swagger
 * /api/v1/webhooks/payment:
 *   post:
 *     summary: Receive a payment webhook event from the gateway
 *     tags: [Webhooks]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WebhookPayload'
 *     responses:
 *       200:
 *         description: Webhook processed successfully
 *       422:
 *         description: Validation error
 */
router.post('/payment', validate(webhookPayloadSchema), receiveWebhook);

export default router;
