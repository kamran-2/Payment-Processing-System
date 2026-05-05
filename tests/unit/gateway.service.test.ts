import { GatewayService } from '../../src/services/gateway.service';
import { gatewayCircuitBreaker } from '../../src/services/circuit-breaker.service';
import { GatewayTimeoutError, GatewayError, CircuitOpenError } from '../../src/utils/errors';

// The gateway service uses the shared circuit breaker singleton — reset it between tests
beforeEach(() => {
  gatewayCircuitBreaker.reset();
});

describe('GatewayService', () => {
  const service = new GatewayService();

  describe('chargePayment', () => {
    it('should return a GatewayResult with outcome SUCCESS when gateway succeeds', async () => {
      // Force SUCCESS outcome by mocking Math.random
      const mockRandom = jest.spyOn(Math, 'random').mockReturnValue(0.3); // < 0.60 → SUCCESS

      const result = await service.chargePayment('pay_test_001');

      expect(result.outcome).toBe('SUCCESS');
      expect(result.gatewayPaymentId).toBeDefined();
      expect(result.gatewayPaymentId).toMatch(/^gw_/);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(result.gatewayResponse).toMatchObject({ status: 'approved' });

      mockRandom.mockRestore();
    });

    it('should throw GatewayError (non-retriable) for DECLINED outcome', async () => {
      // Force DECLINED: 0.60 <= rand < 0.80
      const mockRandom = jest.spyOn(Math, 'random').mockReturnValue(0.70);

      await expect(service.chargePayment('pay_test_002')).rejects.toThrow(GatewayError);

      try {
        jest.spyOn(Math, 'random').mockReturnValue(0.70);
        await service.chargePayment('pay_test_002b');
      } catch (err) {
        expect(err).toBeInstanceOf(GatewayError);
        if (err instanceof GatewayError) {
          expect(err.retriable).toBe(false);
          expect(err.code).toBe('CARD_DECLINED');
        }
      }

      mockRandom.mockRestore();
    });

    it('should throw GatewayError (retriable) for SERVER_ERROR outcome', async () => {
      // Force SERVER_ERROR: 0.90 <= rand < 1.00
      const mockRandom = jest.spyOn(Math, 'random').mockReturnValue(0.95);

      await expect(service.chargePayment('pay_test_003')).rejects.toThrow(GatewayError);

      try {
        jest.spyOn(Math, 'random').mockReturnValue(0.95);
        await service.chargePayment('pay_test_003b');
      } catch (err) {
        expect(err).toBeInstanceOf(GatewayError);
        if (err instanceof GatewayError) {
          expect(err.retriable).toBe(true);
          expect(err.code).toBe('GATEWAY_ERROR');
        }
      }

      mockRandom.mockRestore();
    });

    it('should enforce timeout for TIMEOUT outcome', async () => {
      // Force TIMEOUT: 0.80 <= rand < 0.90
      const mockRandom = jest.spyOn(Math, 'random').mockReturnValue(0.85);

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });

      try {
        const promise = service.chargePayment('pay_test_004');

        // Advance time past the 5000ms gateway timeout
        jest.advanceTimersByTime(6000);

        await expect(promise).rejects.toThrow(GatewayTimeoutError);
      } finally {
        jest.useRealTimers();
        mockRandom.mockRestore();
      }
    }, 15000);

    it('should throw CircuitOpenError when circuit breaker is OPEN', async () => {
      // Force all calls to fail with SERVER_ERROR to trip the circuit
      const mockRandom = jest.spyOn(Math, 'random').mockReturnValue(0.95);

      // Trip the circuit (threshold is 5 by default for gatewayCircuitBreaker)
      for (let i = 0; i < 5; i++) {
        await expect(service.chargePayment(`pay_test_005_${i}`)).rejects.toThrow(GatewayError);
      }

      // Next call should get circuit open error
      await expect(service.chargePayment('pay_test_005_open')).rejects.toThrow(CircuitOpenError);

      mockRandom.mockRestore();
    });
  });
});
