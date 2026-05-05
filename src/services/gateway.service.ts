import { randomUUID } from 'crypto';
import { GatewayError, GatewayTimeoutError } from '../utils/errors';
import { logEvent } from '../utils/logger';
import { GatewayOutcome, GatewayResult } from '../utils/types';
import { gatewayCircuitBreaker } from './circuit-breaker.service';

// Gateway outcome probabilities (cumulative)
const OUTCOME_THRESHOLDS = {
  SUCCESS: 0.60,
  DECLINED: 0.80,
  TIMEOUT: 0.90,
  SERVER_ERROR: 1.00,
} as const;

const GATEWAY_TIMEOUT_MS = 5000;
const MIN_DELAY_MS = 100;
const MAX_DELAY_MS = 3000;

function randomDelay(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function determineOutcome(): GatewayOutcome {
  const rand = Math.random();
  if (rand < OUTCOME_THRESHOLDS.SUCCESS) return 'SUCCESS';
  if (rand < OUTCOME_THRESHOLDS.DECLINED) return 'DECLINED';
  if (rand < OUTCOME_THRESHOLDS.TIMEOUT) return 'TIMEOUT';
  return 'SERVER_ERROR';
}

function createTimeout(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new GatewayTimeoutError()), ms);
    // Allow Node.js to exit even if this timer is still pending
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as NodeJS.Timeout).unref();
    }
  });
}

async function simulateGatewayCall(paymentId: string): Promise<GatewayResult> {
  const startTime = Date.now();
  const outcome = determineOutcome();
  const delay = randomDelay(MIN_DELAY_MS, MAX_DELAY_MS);

  logEvent.gatewayCalled(paymentId, { outcome, delay });

  if (outcome === 'TIMEOUT') {
    // Simulate a call that takes longer than the timeout
    const slowCall = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new GatewayTimeoutError()), GATEWAY_TIMEOUT_MS + 1000);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as NodeJS.Timeout).unref();
      }
    });
    await Promise.race([slowCall, createTimeout(GATEWAY_TIMEOUT_MS)]);
    // Never reached, but TypeScript needs this
    throw new GatewayTimeoutError();
  }

  // Simulate realistic network/processing delay
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, delay);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as NodeJS.Timeout).unref();
    }
  });

  const durationMs = Date.now() - startTime;
  const gatewayPaymentId = `gw_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  switch (outcome) {
    case 'SUCCESS': {
      const result: GatewayResult = {
        outcome: 'SUCCESS',
        gatewayPaymentId,
        gatewayResponse: {
          transactionId: gatewayPaymentId,
          status: 'approved',
          authCode: Math.random().toString(36).slice(2, 8).toUpperCase(),
          timestamp: new Date().toISOString(),
        },
        durationMs,
      };
      logEvent.gatewayResponse(paymentId, outcome, durationMs, { gatewayPaymentId });
      return result;
    }

    case 'DECLINED': {
      const result: GatewayResult = {
        outcome: 'DECLINED',
        gatewayPaymentId,
        gatewayResponse: {
          transactionId: gatewayPaymentId,
          status: 'declined',
          declineCode: 'insufficient_funds',
          message: 'Card declined: insufficient funds',
          timestamp: new Date().toISOString(),
        },
        durationMs,
      };
      logEvent.gatewayResponse(paymentId, outcome, durationMs, { declineCode: 'insufficient_funds' });
      throw new GatewayError('Payment declined: insufficient funds', 'CARD_DECLINED', false);
    }

    case 'SERVER_ERROR': {
      logEvent.gatewayResponse(paymentId, outcome, durationMs, { error: 'server_error' });
      throw new GatewayError('Payment gateway internal error', 'GATEWAY_ERROR', true);
    }

    default: {
      const _exhaustive: never = outcome;
      throw new Error(`Unknown outcome: ${String(_exhaustive)}`);
    }
  }
}

export class GatewayService {
  /**
   * Charge a payment through the (simulated) external gateway.
   * Uses circuit breaker to prevent cascading failures.
   * Wraps the call with a timeout using Promise.race.
   */
  async chargePayment(paymentId: string): Promise<GatewayResult> {
    return gatewayCircuitBreaker.execute(async () => {
      return Promise.race([
        simulateGatewayCall(paymentId),
        createTimeout(GATEWAY_TIMEOUT_MS),
      ]);
    });
  }
}

export const gatewayService = new GatewayService();
