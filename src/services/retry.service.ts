import { GatewayError, GatewayTimeoutError } from '../utils/errors';
import { logEvent } from '../utils/logger';

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;

/**
 * Calculate exponential backoff with jitter.
 * Formula: min(base * 2^attempt + random(0..1000), max)
 */
export function calculateDelay(attempt: number): number {
  const exp = BASE_DELAY_MS * Math.pow(2, attempt);
  const jitter = Math.random() * 1000;
  return Math.min(exp + jitter, MAX_DELAY_MS);
}

/**
 * Determine if an error is transient and worth retrying.
 */
export function isRetriable(error: unknown): boolean {
  if (error instanceof GatewayTimeoutError) {
    return true;
  }
  if (error instanceof GatewayError) {
    return error.retriable;
  }
  // Network errors, connection resets, etc.
  if (error instanceof Error) {
    const retriableMessages = [
      'ECONNRESET',
      'ETIMEDOUT',
      'ECONNREFUSED',
      'ENOTFOUND',
      'socket hang up',
      'connect ETIMEDOUT',
    ];
    return retriableMessages.some((msg) => error.message.includes(msg));
  }
  return false;
}

export interface RetryContext {
  paymentId: string;
  attempt: number;
  maxRetries: number;
}

export class RetryService {
  /**
   * Schedule the next retry by computing the backoff delay.
   * Returns the next retry timestamp.
   */
  scheduleNextRetry(context: RetryContext): Date {
    const { paymentId, attempt } = context;
    const delayMs = calculateDelay(attempt);
    const nextRetryAt = new Date(Date.now() + delayMs);

    logEvent.paymentRetryScheduled(paymentId, attempt, delayMs, {
      nextRetryAt: nextRetryAt.toISOString(),
    });

    return nextRetryAt;
  }

  /**
   * Check whether a payment can still be retried.
   */
  canRetry(retryCount: number, maxRetries: number, error: unknown): boolean {
    if (retryCount >= maxRetries) return false;
    return isRetriable(error);
  }
}

export const retryService = new RetryService();
