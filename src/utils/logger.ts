import winston from 'winston';
import { env } from '../config/env';

const { combine, timestamp, json, colorize, printf, errors } = winston.format;

const developmentFormat = combine(
  errors({ stack: true }),
  timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  colorize({ all: false }),
  printf(({ level, message, timestamp: ts, ...meta }) => {
    const metaStr = Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
    return `${ts} [${level}]: ${message}${metaStr}`;
  }),
);

const productionFormat = combine(
  errors({ stack: true }),
  timestamp(),
  json(),
);

const isTest = env.NODE_ENV === 'test';

export const logger = winston.createLogger({
  level: env.LOG_LEVEL,
  format: env.NODE_ENV === 'production' ? productionFormat : developmentFormat,
  defaultMeta: {
    service: 'payment-processing-system',
    environment: env.NODE_ENV,
  },
  transports: [
    new winston.transports.Console({ silent: isTest }),
  ],
  // Skip process-level handlers in test — they register persistent listeners
  // that prevent Jest workers from exiting cleanly.
  ...(isTest ? {} : {
    exceptionHandlers: [new winston.transports.Console()],
    rejectionHandlers: [new winston.transports.Console()],
  }),
});

// Typed log event helpers
export const logEvent = {
  paymentCreated: (paymentId: string, meta: Record<string, unknown> = {}) => {
    logger.info('payment.created', { event: 'payment.created', paymentId, ...meta });
  },
  paymentStatusChanged: (
    paymentId: string,
    previousStatus: string,
    newStatus: string,
    meta: Record<string, unknown> = {},
  ) => {
    logger.info('payment.status_changed', {
      event: 'payment.status_changed',
      paymentId,
      previousStatus,
      newStatus,
      ...meta,
    });
  },
  paymentRetryScheduled: (paymentId: string, attempt: number, delayMs: number, meta: Record<string, unknown> = {}) => {
    logger.info('payment.retry_scheduled', {
      event: 'payment.retry_scheduled',
      paymentId,
      attempt,
      delayMs,
      ...meta,
    });
  },
  gatewayCalled: (paymentId: string, meta: Record<string, unknown> = {}) => {
    logger.info('gateway.called', { event: 'gateway.called', paymentId, ...meta });
  },
  gatewayResponse: (paymentId: string, outcome: string, durationMs: number, meta: Record<string, unknown> = {}) => {
    logger.info('gateway.response', {
      event: 'gateway.response',
      paymentId,
      outcome,
      durationMs,
      ...meta,
    });
  },
  gatewayTimeout: (paymentId: string, meta: Record<string, unknown> = {}) => {
    logger.warn('gateway.timeout', { event: 'gateway.timeout', paymentId, ...meta });
  },
  lockAcquired: (resource: string, lockToken: string) => {
    logger.debug('lock.acquired', { event: 'lock.acquired', resource, lockToken });
  },
  lockReleased: (resource: string, lockToken: string) => {
    logger.debug('lock.released', { event: 'lock.released', resource, lockToken });
  },
  lockFailed: (resource: string, reason: string) => {
    logger.warn('lock.failed', { event: 'lock.failed', resource, reason });
  },
  circuitBreakerStateChanged: (service: string, previousState: string, newState: string, meta: Record<string, unknown> = {}) => {
    logger.warn('circuit_breaker.state_changed', {
      event: 'circuit_breaker.state_changed',
      service,
      previousState,
      newState,
      ...meta,
    });
  },
  webhookReceived: (eventId: string, eventType: string, paymentId?: string) => {
    logger.info('webhook.received', { event: 'webhook.received', eventId, eventType, paymentId });
  },
  webhookProcessed: (eventId: string, eventType: string, paymentId?: string) => {
    logger.info('webhook.processed', { event: 'webhook.processed', eventId, eventType, paymentId });
  },
  webhookDuplicate: (eventId: string) => {
    logger.info('webhook.duplicate', { event: 'webhook.duplicate', eventId });
  },
};
