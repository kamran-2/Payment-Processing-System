import { CircuitBreakerService, CircuitState } from '../../src/services/circuit-breaker.service';
import { CircuitOpenError } from '../../src/utils/errors';

describe('CircuitBreakerService', () => {
  let cb: CircuitBreakerService;

  beforeEach(() => {
    cb = new CircuitBreakerService({
      threshold: 3,
      windowMs: 60000,
      recoveryTimeoutMs: 5000,
      serviceName: 'test-service',
    });
  });

  describe('Initial state', () => {
    it('should start in CLOSED state', () => {
      expect(cb.getState()).toBe('CLOSED');
    });
  });

  describe('CLOSED → OPEN', () => {
    it('should open after reaching the failure threshold', async () => {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));

      // 3 failures should trip the circuit
      for (let i = 0; i < 3; i++) {
        await expect(cb.execute(failingFn)).rejects.toThrow('fail');
      }

      expect(cb.getState()).toBe('OPEN');
    });

    it('should NOT open before reaching the threshold', async () => {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));

      for (let i = 0; i < 2; i++) {
        await expect(cb.execute(failingFn)).rejects.toThrow('fail');
      }

      expect(cb.getState()).toBe('CLOSED');
    });

    it('should succeed while CLOSED even after some failures', async () => {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      const successFn = jest.fn().mockResolvedValue('ok');

      await expect(cb.execute(failingFn)).rejects.toThrow();
      const result = await cb.execute(successFn);
      expect(result).toBe('ok');
      expect(cb.getState()).toBe('CLOSED');
    });
  });

  describe('OPEN state behavior', () => {
    async function tripCircuit(): Promise<void> {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      for (let i = 0; i < 3; i++) {
        await expect(cb.execute(failingFn)).rejects.toThrow('fail');
      }
    }

    it('should fast-fail with CircuitOpenError when OPEN', async () => {
      await tripCircuit();
      expect(cb.getState()).toBe('OPEN');

      const fn = jest.fn().mockResolvedValue('ok');
      await expect(cb.execute(fn)).rejects.toThrow(CircuitOpenError);
      expect(fn).not.toHaveBeenCalled();
    });

    it('should not call the underlying function when OPEN', async () => {
      await tripCircuit();
      const fn = jest.fn();
      await expect(cb.execute(fn)).rejects.toBeInstanceOf(CircuitOpenError);
      expect(fn).not.toHaveBeenCalled();
    });
  });

  describe('OPEN → HALF_OPEN', () => {
    it('should transition to HALF_OPEN after recovery timeout', async () => {
      jest.useFakeTimers();

      const fastCb = new CircuitBreakerService({
        threshold: 1,
        windowMs: 60000,
        recoveryTimeoutMs: 1000, // 1 second
        serviceName: 'fast-test',
      });

      // Trip the circuit
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      await expect(fastCb.execute(failingFn)).rejects.toThrow('fail');
      expect(fastCb.getState()).toBe('OPEN');

      // Advance time past recovery timeout
      jest.advanceTimersByTime(1001);

      expect(fastCb.getState()).toBe('HALF_OPEN');

      jest.useRealTimers();
    });
  });

  describe('HALF_OPEN behavior', () => {
    async function getHalfOpenCb(): Promise<CircuitBreakerService> {
      jest.useFakeTimers();
      const halfOpenCb = new CircuitBreakerService({
        threshold: 1,
        windowMs: 60000,
        recoveryTimeoutMs: 100,
        serviceName: 'half-open-test',
      });

      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      await expect(halfOpenCb.execute(failingFn)).rejects.toThrow('fail');
      jest.advanceTimersByTime(200);
      expect(halfOpenCb.getState()).toBe('HALF_OPEN');
      return halfOpenCb;
    }

    it('should transition HALF_OPEN → CLOSED on success', async () => {
      const halfOpenCb = await getHalfOpenCb();
      const successFn = jest.fn().mockResolvedValue('recovered');

      const result = await halfOpenCb.execute(successFn);
      expect(result).toBe('recovered');
      expect(halfOpenCb.getState()).toBe('CLOSED');

      jest.useRealTimers();
    });

    it('should transition HALF_OPEN → OPEN on failure', async () => {
      const halfOpenCb = await getHalfOpenCb();
      const failingFn = jest.fn().mockRejectedValue(new Error('still failing'));

      await expect(halfOpenCb.execute(failingFn)).rejects.toThrow('still failing');
      expect(halfOpenCb.getState()).toBe('OPEN');

      jest.useRealTimers();
    });

    it('should only allow one probe request through HALF_OPEN', async () => {
      const halfOpenCb = await getHalfOpenCb();

      // First request goes through (slow)
      let resolveFirst!: (v: string) => void;
      const slowFn = jest.fn().mockReturnValue(
        new Promise<string>((resolve) => { resolveFirst = resolve; }),
      );

      const firstCall = halfOpenCb.execute(slowFn);

      // Second request should fast-fail
      const secondFn = jest.fn().mockResolvedValue('ok');
      await expect(halfOpenCb.execute(secondFn)).rejects.toBeInstanceOf(CircuitOpenError);
      expect(secondFn).not.toHaveBeenCalled();

      // Resolve the first
      resolveFirst('done');
      await firstCall;

      jest.useRealTimers();
    });
  });

  describe('reset', () => {
    it('should reset to CLOSED state', async () => {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      for (let i = 0; i < 3; i++) {
        await expect(cb.execute(failingFn)).rejects.toThrow('fail');
      }
      expect(cb.getState()).toBe('OPEN');

      cb.reset();
      expect(cb.getState()).toBe('CLOSED');
    });
  });

  describe('getStats', () => {
    it('should return current statistics', async () => {
      const stats = cb.getStats();
      expect(stats).toMatchObject({
        state: 'CLOSED',
        failureCount: 0,
        successCount: 0,
      });
    });

    it('should update failure count', async () => {
      const failingFn = jest.fn().mockRejectedValue(new Error('fail'));
      await expect(cb.execute(failingFn)).rejects.toThrow();
      const stats = cb.getStats();
      expect(stats.failureCount).toBe(1);
    });
  });
});
