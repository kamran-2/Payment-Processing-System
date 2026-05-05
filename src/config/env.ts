import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']).default('info'),

  // Database
  DATABASE_URL: z.string().url(),

  // Redis
  REDIS_URL: z.string().default('redis://localhost:6379'),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),

  // Payment Processing
  DEFAULT_MAX_RETRIES: z.coerce.number().int().nonnegative().default(3),
  LOCK_TTL_MS: z.coerce.number().int().positive().default(30000),
  IDEMPOTENCY_TTL_SECONDS: z.coerce.number().int().positive().default(86400),

  // Circuit Breaker
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().positive().default(5),
  CIRCUIT_BREAKER_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),

  // Rate Limiting
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),
  PAYMENT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),

  // Test
  TEST_DATABASE_URL: z.string().url().optional(),
});

function parseEnv() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const formatted = result.error.format();
    console.error('Invalid environment variables:', JSON.stringify(formatted, null, 2));
    throw new Error('Invalid environment variables. Check the logs for details.');
  }
  return result.data;
}

export const env = parseEnv();
export type Env = z.infer<typeof envSchema>;
