import { Request, Response, NextFunction } from 'express';
import { PaymentStatus } from '@prisma/client';
import { idempotencyMiddleware } from '../../src/middleware/idempotency';

// ─── Mocks ────────────────────────────────────────────────────────────────────
// Factories run BEFORE module-level const declarations (jest.mock is hoisted),
// so mock objects must be created INSIDE the factory, not referenced from outside.

jest.mock('../../src/config/redis', () => {
  const redis = {
    get: jest.fn(),
    set: jest.fn().mockResolvedValue('OK'),
  };
  // Plain function (not jest.fn) so resetMocks:true doesn't wipe the implementation
  return { getRedisClient: () => redis };
});

jest.mock('../../src/config/database', () => ({
  prisma: {
    idempotencyRecord: {
      findUnique: jest.fn(),
      upsert: jest.fn().mockResolvedValue({}),
    },
  },
}));

// ─── Typed references to mock internals ──────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockRedis = require('../../src/config/redis').getRedisClient() as {
  get: jest.Mock;
  set: jest.Mock;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockIdempotencyRecord = require('../../src/config/database').prisma
  .idempotencyRecord as {
  findUnique: jest.Mock;
  upsert: jest.Mock;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeReq(idempotencyKey?: string): Partial<Request> {
  return {
    headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
  };
}

interface MockRes {
  statusCode: number;
  _body: unknown;
  set: jest.Mock;
  status: jest.Mock;
  json: jest.Mock;
}

function makeRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    _body: undefined,
    set: jest.fn().mockReturnThis(),
    status: jest.fn().mockImplementation((code: number) => { res.statusCode = code; return res; }),
    json: jest.fn().mockImplementation((body: unknown) => { res._body = body; return res; }),
  };
  return res;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('idempotencyMiddleware', () => {
  let next: jest.Mock<NextFunction>;

  beforeEach(() => {
    next = jest.fn();
    mockRedis.get.mockReset();
    mockRedis.set.mockReset().mockResolvedValue('OK');
    mockIdempotencyRecord.findUnique.mockReset();
    mockIdempotencyRecord.upsert.mockReset().mockResolvedValue({});
  });

  it('should return 400 when Idempotency-Key header is missing', () => {
    const req = makeReq(); // no key
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('should return cached Redis response with Idempotency-Replayed: true (payment already SUCCESS)', async () => {
    // Simulates: payment was created (PENDING), processed to SUCCESS,
    // Redis still has the original 201 response cached.
    const cachedEntry = {
      statusCode: 201,
      body: {
        success: true,
        data: { id: 'pay_001', status: PaymentStatus.SUCCESS, amount: '99.99' },
      },
    };
    mockRedis.get.mockResolvedValue(JSON.stringify(cachedEntry));

    const req = makeReq('key-redis-hit');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    expect(res.set).toHaveBeenCalledWith('Idempotency-Replayed', 'true');
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(cachedEntry.body);
    // Must NOT reach the payment handler — no duplicate processing
    expect(next).not.toHaveBeenCalled();
  });

  it('should use DB fallback when Redis TTL expired and set Idempotency-Replayed: true', async () => {
    // Simulates: Redis key expired after 24h, but the idempotencyRecord is still in DB.
    mockRedis.get.mockResolvedValue(null);

    const dbRecord = {
      key: 'key-db-fallback',
      statusCode: 201,
      response: {
        success: true,
        data: { id: 'pay_002', status: PaymentStatus.SUCCESS, amount: '50.00' },
      },
      expiresAt: new Date(Date.now() + 3600 * 1000), // valid, 1h remaining
    };
    mockIdempotencyRecord.findUnique.mockResolvedValue(dbRecord);

    const req = makeReq('key-db-fallback');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    // Header must be set even on the DB fallback path
    expect(res.set).toHaveBeenCalledWith('Idempotency-Replayed', 'true');
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(dbRecord.response);

    // Must restore back to Redis so subsequent requests are fast
    expect(mockRedis.set).toHaveBeenCalledWith(
      'idempotency:key-db-fallback',
      expect.any(String),
      'EX',
      expect.any(Number),
    );

    // Must NOT reach the payment handler
    expect(next).not.toHaveBeenCalled();
  });

  it('should ignore expired DB records and proceed to the handler', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockIdempotencyRecord.findUnique.mockResolvedValue({
      key: 'key-expired',
      statusCode: 201,
      response: { success: true, data: {} },
      expiresAt: new Date(Date.now() - 1000), // expired 1 second ago
    });

    const req = makeReq('key-expired');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    expect(next).toHaveBeenCalled();
    expect(res.set).not.toHaveBeenCalledWith('Idempotency-Replayed', 'true');
  });

  it('should call next on a true cache miss (brand new request)', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockIdempotencyRecord.findUnique.mockResolvedValue(null);

    const req = makeReq('key-new');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    expect(next).toHaveBeenCalled();
    expect(res.set).not.toHaveBeenCalledWith('Idempotency-Replayed', 'true');
  });

  it('should store response in Redis and DB (immutable: update is no-op) after new request', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockIdempotencyRecord.findUnique.mockResolvedValue(null);

    const req = makeReq('key-capture');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    expect(next).toHaveBeenCalled();

    // Simulate the actual payment handler calling res.json with a 201
    res.statusCode = 201;
    res.json({ success: true, data: { id: 'pay_new', status: 'PENDING' } });
    await new Promise(setImmediate);

    expect(mockRedis.set).toHaveBeenCalledWith(
      'idempotency:key-capture',
      expect.any(String),
      'EX',
      expect.any(Number),
    );

    expect(mockIdempotencyRecord.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'key-capture' },
        create: expect.objectContaining({ key: 'key-capture', statusCode: 201 }),
        update: {}, // intentional no-op — first write wins, records are immutable
      }),
    );
  });

  it('should NOT cache non-2xx responses (validation errors, etc.)', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockIdempotencyRecord.findUnique.mockResolvedValue(null);

    const req = makeReq('key-error');
    const res = makeRes();

    idempotencyMiddleware(req as Request, res as unknown as Response, next);
    await new Promise(setImmediate);

    // Simulate a 422 validation error
    res.statusCode = 422;
    res.json({ success: false, error: { message: 'Validation failed' } });
    await new Promise(setImmediate);

    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockIdempotencyRecord.upsert).not.toHaveBeenCalled();
  });
});
