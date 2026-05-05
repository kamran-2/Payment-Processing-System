import swaggerJsdoc from 'swagger-jsdoc';
import { env } from '../config/env';

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Payment Processing System API',
      version: '1.0.0',
      description: `
A production-grade payment processing system with:
- Idempotency support via \`Idempotency-Key\` header
- Distributed locking with Redis (SET NX)
- Exponential backoff retry with BullMQ
- Circuit breaker pattern for gateway resilience
- Full audit trail via payment events
      `,
      contact: {
        name: 'Payment System Support',
        email: 'support@example.com',
      },
    },
    servers: [
      {
        url: `http://localhost:${env.PORT}`,
        description: 'Development server',
      },
    ],
    components: {
      schemas: {
        CreatePaymentInput: {
          type: 'object',
          required: ['amount'],
          properties: {
            amount: {
              type: 'string',
              description: 'Payment amount as decimal string (e.g. "99.99")',
              example: '99.99',
            },
            currency: {
              type: 'string',
              description: 'ISO 4217 currency code',
              default: 'USD',
              example: 'USD',
            },
            description: {
              type: 'string',
              maxLength: 500,
              example: 'Order #12345',
            },
            customerId: {
              type: 'string',
              example: 'cust_abc123',
            },
            metadata: {
              type: 'object',
              additionalProperties: true,
              example: { orderId: '12345', source: 'web' },
            },
            maxRetries: {
              type: 'integer',
              minimum: 0,
              maximum: 10,
              default: 3,
            },
          },
        },
        PaymentResponse: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            idempotencyKey: { type: 'string' },
            amount: { type: 'string', example: '99.99' },
            currency: { type: 'string', example: 'USD' },
            status: {
              type: 'string',
              enum: ['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED'],
            },
            description: { type: 'string', nullable: true },
            customerId: { type: 'string', nullable: true },
            gatewayPaymentId: { type: 'string', nullable: true },
            gatewayResponse: { type: 'object', nullable: true },
            retryCount: { type: 'integer', example: 0 },
            maxRetries: { type: 'integer', example: 3 },
            nextRetryAt: { type: 'string', format: 'date-time', nullable: true },
            errorMessage: { type: 'string', nullable: true },
            metadata: { type: 'object', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        WebhookPayload: {
          type: 'object',
          required: ['eventId', 'eventType', 'timestamp'],
          properties: {
            eventId: {
              type: 'string',
              description: 'Unique event identifier for deduplication',
              example: 'evt_abc123',
            },
            eventType: {
              type: 'string',
              example: 'payment.succeeded',
            },
            paymentId: {
              type: 'string',
              format: 'uuid',
              example: '550e8400-e29b-41d4-a716-446655440000',
            },
            gatewayPaymentId: {
              type: 'string',
              example: 'gw_xyz789',
            },
            status: {
              type: 'string',
              example: 'succeeded',
            },
            metadata: {
              type: 'object',
              additionalProperties: true,
            },
            timestamp: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: false },
            error: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                code: { type: 'string' },
                details: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      path: { type: 'string' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
        PaginatedPayments: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'array',
              items: { $ref: '#/components/schemas/PaymentResponse' },
            },
            meta: {
              type: 'object',
              properties: {
                total: { type: 'integer' },
                page: { type: 'integer' },
                limit: { type: 'integer' },
                totalPages: { type: 'integer' },
              },
            },
          },
        },
      },
      parameters: {
        IdempotencyKey: {
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          schema: { type: 'string' },
          description: 'Unique key to ensure idempotency (UUID recommended)',
        },
      },
    },
    tags: [
      { name: 'Payments', description: 'Payment CRUD and processing operations' },
      { name: 'Webhooks', description: 'Webhook event handling' },
    ],
  },
  apis: ['./src/routes/*.ts', './src/controllers/*.ts'],
};

export const swaggerSpec = swaggerJsdoc(options);
