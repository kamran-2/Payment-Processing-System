import { CircuitOpenError } from '../utils/errors';
import { logEvent } from '../utils/logger';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  threshold?: number;        // Number of failures to trip circuit (default: 5)
  windowMs?: number;         // Time window for failure counting (default: 60000ms)
  recoveryTimeoutMs?: number; // Time before transitioning OPEN → HALF_OPEN (default: 60000ms)
  serviceName?: string;
}

interface FailureRecord {
  timestamp: number;
}

export class CircuitBreakerService {
  private state: CircuitState = 'CLOSED';
  private failures: FailureRecord[] = [];
  private successes = 0;
  private lastOpenedAt: number | null = null;
  private halfOpenAttemptInProgress = false;

  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly recoveryTimeoutMs: number;
  public readonly serviceName: string;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = options.threshold ?? 5;
    this.windowMs = options.windowMs ?? 60000;
    this.recoveryTimeoutMs = options.recoveryTimeoutMs ?? 60000;
    this.serviceName = options.serviceName ?? 'default';
  }

  getState(): CircuitState {
    this.evaluateState();
    return this.state;
  }

  getStats() {
    this.pruneOldFailures();
    return {
      state: this.state,
      failureCount: this.failures.length,
      successCount: this.successes,
      lastOpenedAt: this.lastOpenedAt,
    };
  }

  /**
   * Execute a function through the circuit breaker.
   * - CLOSED: execute normally
   * - OPEN: fast-fail with CircuitOpenError
   * - HALF_OPEN: allow one request; success → CLOSED, failure → OPEN
   */
  async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.evaluateState();

    if (this.state === 'OPEN') {
      throw new CircuitOpenError(this.serviceName);
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenAttemptInProgress) {
        // Only allow one probe request through HALF_OPEN
        throw new CircuitOpenError(this.serviceName);
      }
      this.halfOpenAttemptInProgress = true;
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    } finally {
      if (this.state === 'HALF_OPEN') {
        this.halfOpenAttemptInProgress = false;
      }
    }
  }

  private onSuccess(): void {
    this.successes++;

    if (this.state === 'HALF_OPEN') {
      const previousState = this.state;
      this.transitionTo('CLOSED');
      this.failures = [];
      this.successes = 0;
      logEvent.circuitBreakerStateChanged(this.serviceName, previousState, 'CLOSED', {
        reason: 'probe request succeeded',
      });
    }
  }

  private onFailure(): void {
    const now = Date.now();
    this.failures.push({ timestamp: now });
    this.pruneOldFailures();

    if (this.state === 'HALF_OPEN') {
      const previousState = this.state;
      this.lastOpenedAt = now;
      this.halfOpenAttemptInProgress = false;
      this.transitionTo('OPEN');
      logEvent.circuitBreakerStateChanged(this.serviceName, previousState, 'OPEN', {
        reason: 'probe request failed',
      });
      return;
    }

    if (this.state === 'CLOSED' && this.failures.length >= this.threshold) {
      const previousState = this.state;
      this.lastOpenedAt = now;
      this.transitionTo('OPEN');
      logEvent.circuitBreakerStateChanged(this.serviceName, previousState, 'OPEN', {
        reason: `failure threshold reached: ${this.failures.length}/${this.threshold}`,
        failureCount: this.failures.length,
      });
    }
  }

  private evaluateState(): void {
    if (this.state === 'OPEN' && this.lastOpenedAt !== null) {
      const elapsed = Date.now() - this.lastOpenedAt;
      if (elapsed >= this.recoveryTimeoutMs) {
        const previousState = this.state;
        this.transitionTo('HALF_OPEN');
        logEvent.circuitBreakerStateChanged(this.serviceName, previousState, 'HALF_OPEN', {
          reason: 'recovery timeout elapsed',
          elapsedMs: elapsed,
        });
      }
    }
  }

  private transitionTo(newState: CircuitState): void {
    this.state = newState;
  }

  private pruneOldFailures(): void {
    const cutoff = Date.now() - this.windowMs;
    this.failures = this.failures.filter((f) => f.timestamp > cutoff);
  }

  // For testing: reset the circuit breaker
  reset(): void {
    this.state = 'CLOSED';
    this.failures = [];
    this.successes = 0;
    this.lastOpenedAt = null;
    this.halfOpenAttemptInProgress = false;
  }
}

// Singleton circuit breaker for the payment gateway
export const gatewayCircuitBreaker = new CircuitBreakerService({
  threshold: 5,
  windowMs: 60000,
  recoveryTimeoutMs: 60000,
  serviceName: 'payment-gateway',
});
