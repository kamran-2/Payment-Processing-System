# Payment Processing System

A production-grade payment processing system built with Node.js, TypeScript, PostgreSQL, Redis, and BullMQ. Implements idempotency, distributed locking, exponential backoff retry, circuit breaker, and full audit logging.

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Prerequisites & Setup](#prerequisites--setup)
3. [Environment Variables](#environment-variables)
4. [API Documentation](#api-documentation)
5. [Design Decisions](#design-decisions)
6. [Running Tests](#running-tests)
7. [Scalability Considerations](#scalability-considerations)

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│                    Express HTTP Server                   │
│  Rate Limiter → Idempotency MW → Validation → Controller│
└───────────────────────┬─────────────────────────────────┘
                        │
           ┌────────────▼────────────┐
           │     Payment Service      │
           │  (Core Business Logic)   │
           └──┬──────────┬───────────┘
              │          │
    ┌─────────▼──┐  ┌────▼──────────────┐
    │  BullMQ    │  │  Redis Lock       │
    │  Queue     │  │  (SET NX PX)      │
    └─────────┬──┘  └───────────────────┘
              │
    ┌─────────▼──────────────────────┐
    │        BullMQ Worker            │
    │  (exponential backoff retries)  │
    └─────────┬──────────────────────┘
              │
    ┌─────────▼──────────────────────┐
    │     Gateway Service             │
    │  Circuit Breaker → Simulation  │
    └─────────┬──────────────────────┘
              │
    ┌─────────▼──────────────────────┐
    │     PostgreSQL (Prisma ORM)    │
    │  payments, payment_events,     │
    │  webhook_events, idempotency   │
    └────────────────────────────────┘
```

### Payment Lifecycle

```
PENDING ──► PROCESSING ──► SUCCESS
                │
                └──► FAILED ──► PROCESSING (retry)
                                    │
                                    └──► FAILED (terminal, max retries exceeded)
```

### Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js 20 |
| Language | TypeScript 5 (strict mode) |
| HTTP Framework | Express.js |
| Database | PostgreSQL 16 + Prisma ORM |
| Cache / Locks | Redis 7 (ioredis) |
| Queue | BullMQ |
| Logging | Winston (structured JSON) |
| Validation | Zod |
| API Docs | Swagger UI (swagger-jsdoc) |
| Testing | Jest + ts-jest |

---

## Prerequisites & Setup

### Option 1: Docker Compose (Recommended)

```bash
# 1. Clone the repository
git clone https://github.com/kamran-2/Payment-Processing-System.git
cd Payment-Processing-System

# 2. Copy environment file
cp .env.example .env

# 3. Start all services (app + postgres + redis)
docker-compose up -d

# 4. Run database migrations
docker-compose exec app npx prisma migrate deploy

# 5. Check health
curl http://localhost:3000/health
```

### Option 2: Local Development

**Requirements:**
- Node.js >= 20
- PostgreSQL 16
- Redis 7

```bash
# 1. Install dependencies
npm install

# 2. Copy and configure environment
cp .env.example .env
# Edit .env with your database and Redis credentials

# 3. Generate Prisma client
npm run prisma:generate

# 4. Run migrations
npm run prisma:migrate

# 5. Start development server (with hot reload)
npm run dev
```

The API will be available at `http://localhost:3000`.
Swagger docs at `http://localhost:3000/api-docs`.

---

## Environment Variables

See `.env.example` for all variables. Key ones:

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP server port |
| `DATABASE_URL` | — | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `DEFAULT_MAX_RETRIES` | `3` | Max gateway retry attempts |
| `LOCK_TTL_MS` | `30000` | Distributed lock TTL (ms) |
| `IDEMPOTENCY_TTL_SECONDS` | `86400` | Idempotency cache TTL (24h) |
| `CIRCUIT_BREAKER_THRESHOLD` | `5` | Failures before circuit opens |
| `CIRCUIT_BREAKER_TIMEOUT_MS` | `60000` | Recovery timeout (ms) |
| `RATE_LIMIT_WINDOW_MS` | `900000` | Rate limit window (15min) |
| `RATE_LIMIT_MAX_REQUESTS` | `100` | Global requests per window |
| `PAYMENT_RATE_LIMIT_MAX` | `20` | Payment creation per window |
| `TEST_DATABASE_URL` | — | DB URL for integration tests |

---

## API Documentation

Interactive docs: `http://localhost:3000/api-docs`
OpenAPI spec: `http://localhost:3000/api-docs.json`

### Endpoints

#### Create Payment

```
POST /api/v1/payments
Headers:
  Idempotency-Key: <unique-uuid>   (required)
  Content-Type: application/json

Body:
{
  "amount": "99.99",          // required, decimal string
  "currency": "USD",          // optional, default "USD"
  "description": "Order #42", // optional
  "customerId": "cust_123",   // optional
  "maxRetries": 3,            // optional, default 3
  "metadata": {}              // optional
}

Response 201:
{
  "success": true,
  "data": {
    "id": "uuid",
    "idempotencyKey": "...",
    "amount": "99.99",
    "currency": "USD",
    "status": "PENDING",
    "retryCount": 0,
    "maxRetries": 3,
    "createdAt": "...",
    "updatedAt": "..."
  }
}
```

**Idempotency**: Repeating the same `Idempotency-Key` returns the original response with header `Idempotency-Replayed: true`.

#### Get Payment

```
GET /api/v1/payments/:id

Response 200:
{ "success": true, "data": { ...PaymentResponse } }

Response 404:
{ "success": false, "error": { "message": "Payment not found: ...", "code": "PAYMENT_NOT_FOUND" } }
```

#### List Payments

```
GET /api/v1/payments?status=PENDING&page=1&limit=20&customerId=cust_123

Response 200:
{
  "success": true,
  "data": [...],
  "meta": { "total": 100, "page": 1, "limit": 20, "totalPages": 5 }
}
```

#### Retry Payment

```
POST /api/v1/payments/:id/retry

Response 200:
{ "success": true, "data": {...}, "message": "Payment retry queued successfully" }

Response 409: (if status is not FAILED, or max retries exceeded)
```

#### Receive Webhook

```
POST /api/v1/webhooks/payment
Content-Type: application/json

Body:
{
  "eventId": "evt_unique_123",          // required, for deduplication
  "eventType": "payment.succeeded",     // required
  "paymentId": "uuid",                  // optional
  "gatewayPaymentId": "gw_abc",         // optional
  "status": "succeeded",               // optional, triggers state transition
  "timestamp": "2024-01-01T00:00:00Z"  // required ISO 8601
}

Response 200:
{ "success": true, "data": { "processed": true, "duplicate": false, ... } }
```

Duplicate `eventId` returns `{ "success": true, "duplicate": true }` (200, not 4xx).

#### Health Check

```
GET /health

Response 200:
{
  "status": "ok",
  "timestamp": "...",
  "services": { "database": "ok", "redis": "ok" },
  "circuitBreaker": { "state": "CLOSED", "failureCount": 0 }
}
```

---

## Design Decisions

### Idempotency

Idempotency uses a two-layer approach:

1. **Redis (L1 cache, TTL 24h)**: O(1) lookup using key `idempotency:{key}`. Fast path for repeated requests.
2. **PostgreSQL `idempotency_records` table (L2, durable)**: Survives Redis restarts. Key is the full idempotency string; response and status code are stored as JSON.

The middleware intercepts `res.json()` to capture the response after it is generated, then stores it in both layers. Replayed responses include the `Idempotency-Replayed: true` header.

### Concurrency Control

Each payment processing attempt acquires a Redis lock:

```
SET payment:lock:{paymentId} {randomToken} NX PX 30000
```

- **NX**: Only set if key does not exist (atomic test-and-set)
- **PX 30000**: Auto-expiry at 30s to prevent deadlocks on crash
- **Lua script for release**: Atomic check-and-delete prevents releasing another holder's lock

If the lock cannot be acquired, a `LockAcquisitionError` (HTTP 409) is returned immediately without blocking.

### Retry & Backoff

Formula: `min(1000 * 2^attempt + random(0..1000), 30000)` ms

| Attempt | Base | With Jitter | Capped |
|---------|------|-------------|--------|
| 0 | 1s | 1.0–2.0s | — |
| 1 | 2s | 2.0–3.0s | — |
| 2 | 4s | 4.0–5.0s | — |
| 3 | 8s | 8.0–9.0s | — |
| 4 | 16s | 16.0–17.0s | — |
| 5+ | 32s+ | — | 30s |

Only retriable errors (timeouts, `GATEWAY_ERROR`, network errors) are retried. Card declines (`CARD_DECLINED`) fail immediately.

BullMQ is used as the retry scheduler: jobs are enqueued with a `delay` equal to the calculated backoff. The worker picks them up after the delay.

### Circuit Breaker

State machine (in-memory per process instance):

```
CLOSED ──(≥5 failures in 60s)──► OPEN
  ▲                                │
  │(probe success)         (60s elapsed)
  │                                ▼
  └─────────────────────── HALF_OPEN
                           (1 probe allowed)
```

- **CLOSED**: Normal operation
- **OPEN**: Fast-fail all requests with HTTP 503
- **HALF_OPEN**: One probe request is allowed through; success resets to CLOSED, failure returns to OPEN

**Note**: The circuit breaker state is stored per-process in memory. In a multi-instance production deployment, use a Redis-backed circuit breaker (e.g., `opossum` library or custom Redis counters with expiry) to share state across instances.

### Webhook Deduplication

1. Unique DB constraint on `webhook_events.event_id`
2. On duplicate: returns 200 (not 4xx) with `{ duplicate: true }` — idempotent
3. State transitions use `SELECT FOR UPDATE NOWAIT` inside a transaction to prevent races

### State Machine Enforcement

Valid transitions are defined in `src/utils/types.ts`:

```
PENDING    → [PROCESSING]
PROCESSING → [SUCCESS, FAILED]
FAILED     → [PROCESSING]  (retry path only)
SUCCESS    → []            (terminal)
```

Any invalid transition throws `InvalidStateTransitionError` (HTTP 409).

### Money Handling

All monetary amounts use `Decimal.js` / PostgreSQL `DECIMAL(12,2)`. Float arithmetic is never used for currency. Amounts are stored as strings in API responses.

---

## Running Tests

```bash
# Run all tests
npm test

# Run only unit tests (no DB/Redis required)
npm run test:unit

# Run only integration tests (requires TEST_DATABASE_URL)
npm run test:integration

# Run with coverage report
npm run test:coverage
```

### Unit Tests

Unit tests mock Prisma and Redis — no real database or Redis connection required:

- `tests/unit/payment.service.test.ts` — payment lifecycle, idempotency, error states
- `tests/unit/retry.service.test.ts` — backoff calculation, retriable error detection
- `tests/unit/circuit-breaker.test.ts` — state machine transitions
- `tests/unit/gateway.service.test.ts` — outcome simulation, timeout enforcement
- `tests/unit/webhook.service.test.ts` — deduplication, state transitions, out-of-order events

### Integration Tests

Integration tests require a real PostgreSQL database. Set `TEST_DATABASE_URL` in `.env`:

```bash
TEST_DATABASE_URL=postgresql://payment_user:payment_pass@localhost:5432/payment_db_test
npm run test:integration
```

Tests are skipped (`describe.skip`) when `TEST_DATABASE_URL` is not set, so `npm test` always passes in CI environments without a DB.

---

## Scalability Considerations

### Horizontal Scaling

The application is designed for horizontal scaling with minor caveats:

| Component | Multi-instance Behavior |
|-----------|------------------------|
| Express Server | Stateless, scale freely |
| BullMQ Worker | Multiple workers compete for jobs (safe, uses Redis atomic ops) |
| Redis Distributed Lock | Fully distributed, works across instances |
| Circuit Breaker | **Per-instance memory** — replace with Redis counters for shared state |
| Rate Limiter | In-memory by default — use `rate-limit-redis` store for distributed limiting |

### Database

- All queries use indexed columns (`id`, `idempotency_key`, `customer_id`)
- `SELECT FOR UPDATE NOWAIT` prevents lock waits in webhook processing
- Consider read replicas for `GET /api/v1/payments` list queries at high volume

### Queue Scaling

BullMQ workers can be scaled out independently:

```bash
# In production: run workers as separate containers
NODE_ENV=production node -e "require('./dist/queues/payment.worker').startPaymentWorker()"
```

Use `WORKER_CONCURRENCY` env var (or modify the worker) to tune per-worker parallelism.

### Redis

For high availability, use Redis Sentinel or Redis Cluster. The `ioredis` client supports both. Update `REDIS_URL` to use Sentinel or cluster URL format.

### Observability

- All log events include `event`, `paymentId`, and timing fields
- Winston outputs JSON in production — pipe to ELK stack, Datadog, or CloudWatch
- Add Prometheus metrics middleware (`prom-client`) for latency histograms and error rates