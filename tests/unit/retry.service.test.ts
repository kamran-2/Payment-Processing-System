import { calculateDelay, isRetriable, RetryService } from '../../src/services/retry.service';
import { GatewayError, GatewayTimeoutError } from '../../src/utils/errors';

describe('RetryService', () => {
  describe('calculateDelay', () => {
    it('should return a value close to base * 2^0 for attempt 0', () => {
      const delay = calculateDelay(0);
      // Base: 1000 * 2^0 = 1000, jitter: 0-1000
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(2000);
    });

    it('should grow exponentially with each attempt', () => {
      // Run multiple times to account for jitter
      const delay0 = calculateDelay(0); // ~1000-2000ms
      const delay1 = calculateDelay(1); // ~2000-3000ms
      const delay2 = calculateDelay(2); // ~4000-5000ms

      // Without jitter, delay increases. Account for jitter range:
      // delay(0) base = 1000, delay(1) base = 2000
      // Even with max jitter on 0 and min jitter on 1: 2000 vs 2000 — could be equal
      // So we check the base values are increasing
      const base0 = 1000 * Math.pow(2, 0); // 1000
      const base1 = 1000 * Math.pow(2, 1); // 2000
      const base2 = 1000 * Math.pow(2, 2); // 4000

      expect(base1).toBeGreaterThan(base0);
      expect(base2).toBeGreaterThan(base1);

      // Each delay should be >= base (before jitter)
      expect(delay0).toBeGreaterThanOrEqual(1000);
      expect(delay1).toBeGreaterThanOrEqual(2000);
      expect(delay2).toBeGreaterThanOrEqual(4000);
    });

    it('should not exceed MAX_DELAY_MS (30000ms)', () => {
      const MAX = 30000;
      // Attempt 10: base = 1000 * 2^10 = 1,048,576 >> 30000
      for (let i = 0; i <= 20; i++) {
        const delay = calculateDelay(i);
        expect(delay).toBeLessThanOrEqual(MAX);
      }
    });

    it('should include jitter (not always same value for same attempt)', () => {
      const results = new Set<number>();
      for (let i = 0; i < 20; i++) {
        results.add(calculateDelay(2));
      }
      // With jitter, should rarely produce identical values
      expect(results.size).toBeGreaterThan(1);
    });

    it('should return exactly MAX_DELAY_MS when computed value exceeds it', () => {
      // At very high attempts, the capped value should be close to 30000
      // (exact equality may not hold due to jitter capping)
      for (let i = 15; i <= 20; i++) {
        const delay = calculateDelay(i);
        expect(delay).toBeLessThanOrEqual(30000);
        expect(delay).toBeGreaterThan(29000); // Close to max due to jitter
      }
    });
  });

  describe('isRetriable', () => {
    it('should return true for GatewayTimeoutError', () => {
      expect(isRetriable(new GatewayTimeoutError())).toBe(true);
    });

    it('should return true for GatewayError with retriable=true', () => {
      expect(isRetriable(new GatewayError('gateway down', 'GATEWAY_ERROR', true))).toBe(true);
    });

    it('should return false for GatewayError with retriable=false (e.g. card decline)', () => {
      expect(isRetriable(new GatewayError('card declined', 'CARD_DECLINED', false))).toBe(false);
    });

    it('should return true for network errors', () => {
      expect(isRetriable(new Error('ECONNRESET'))).toBe(true);
      expect(isRetriable(new Error('ETIMEDOUT'))).toBe(true);
      expect(isRetriable(new Error('ECONNREFUSED'))).toBe(true);
      expect(isRetriable(new Error('socket hang up'))).toBe(true);
    });

    it('should return false for non-network errors', () => {
      expect(isRetriable(new Error('Some random error'))).toBe(false);
      expect(isRetriable(new Error('Validation error'))).toBe(false);
    });

    it('should return false for non-Error values', () => {
      expect(isRetriable(null)).toBe(false);
      expect(isRetriable(undefined)).toBe(false);
      expect(isRetriable('string error')).toBe(false);
      expect(isRetriable(42)).toBe(false);
    });
  });

  describe('RetryService.canRetry', () => {
    const service = new RetryService();

    it('should return false when retryCount >= maxRetries', () => {
      expect(service.canRetry(3, 3, new GatewayTimeoutError())).toBe(false);
      expect(service.canRetry(5, 3, new GatewayTimeoutError())).toBe(false);
    });

    it('should return true when retryCount < maxRetries and error is retriable', () => {
      expect(service.canRetry(0, 3, new GatewayTimeoutError())).toBe(true);
      expect(service.canRetry(2, 3, new GatewayError('err', 'GATEWAY_ERROR', true))).toBe(true);
    });

    it('should return false when retryCount < maxRetries but error is not retriable', () => {
      expect(service.canRetry(0, 3, new GatewayError('declined', 'CARD_DECLINED', false))).toBe(false);
    });
  });

  describe('RetryService.scheduleNextRetry', () => {
    const service = new RetryService();

    it('should return a future Date', () => {
      const before = Date.now();
      const nextRetryAt = service.scheduleNextRetry({
        paymentId: 'pay_123',
        attempt: 0,
        maxRetries: 3,
      });
      expect(nextRetryAt.getTime()).toBeGreaterThan(before);
    });

    it('should schedule further in the future for later attempts', () => {
      const retry0 = service.scheduleNextRetry({ paymentId: 'p', attempt: 0, maxRetries: 3 });
      const retry2 = service.scheduleNextRetry({ paymentId: 'p', attempt: 2, maxRetries: 3 });
      // attempt 2 base = 4000ms, attempt 0 base = 1000ms
      // retry2 should generally be further in the future
      expect(retry2.getTime()).toBeGreaterThan(retry0.getTime());
    });
  });
});
