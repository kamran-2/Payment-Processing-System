// Set required env vars before any module is imported so Zod validation passes.
// Unit tests mock the actual clients; these values are never used for real connections.
process.env['NODE_ENV'] = 'test';
process.env['DATABASE_URL'] =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://test:test@localhost:5432/payment_test';
process.env['REDIS_URL'] = 'redis://localhost:6379';
