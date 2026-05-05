# System Architecture — Payment Processing System

## High-Level Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│                            CLIENT / API CONSUMER                        │
│                    (REST HTTP calls + Idempotency-Key header)           │
└───────────────────────────┬─────────────────────────────────────────────┘
                            │ HTTP (port 3000)
                            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         EXPRESS APPLICATION                             │
│                                                                         │
│  ┌──────────────────────────────────────────────────────────────────┐   │
│  │                      MIDDLEWARE PIPELINE                         │   │
│  │  JSON Parser → CORS → Security Headers → Trust Proxy            │   │
│  │  → Global Rate Limiter (100 req/15min)                          │   │
│  │  → Request Logger                                                │   │
│  │  → Idempotency Check (Redis → DB → Service)                     │   │
│  │  → Zod Validation                                                │   │
│  │  → Payment Rate Limiter (20 req/15min, POST /payments only)     │   │
│  └──────────────────────────────────────────────────────────────────┘   │
│                                                                         │
│  ┌─────────────────────────┐   ┌──────────────────────────────────┐    │
│  │     PAYMENT ROUTES      │   │         WEBHOOK ROUTES           │    │
│  │  POST   /payments       │   │  POST /webhooks/payment          │    │
│  │  GET    /payments       │   └─────────────┬────────────────────┘    │
│  │  GET    /payments/:id   │                 │                          │
│  │  POST   /payments/:id/  │                 │                          │
│  │         retry           │                 │                          │
│  └───────────┬─────────────┘                 │                          │
│              │                               │                          │
│  ┌───────────▼───────────┐   ┌───────────────▼─────────────────────┐   │
│  │  PAYMENT CONTROLLER   │   │         WEBHOOK CONTROLLER          │   │
│  └───────────┬───────────┘   └───────────────┬─────────────────────┘   │
└──────────────┼───────────────────────────────┼─────────────────────────┘
               │                               │
               ▼                               ▼
┌──────────────────────────┐   ┌───────────────────────────────────────┐
│     PAYMENT SERVICE      │   │           WEBHOOK SERVICE             │
│                          │   │                                       │
│  createPayment()         │   │  processWebhook()                     │
│  getPayment()            │   │  • Deduplication (event_id UNIQUE)    │
│  listPayments()          │   │  • SELECT FOR UPDATE NOWAIT           │
│  processPayment()        │   │  • Status mapping & state transitions │
│  retryPayment()          │   │  • Audit event logging                │
└──────┬───────────────────┘   └───────────────────────────────────────┘
       │
       ├──────────────────────────┐
       │                          │
       ▼                          ▼
┌──────────────────┐   ┌────────────────────────┐
│  LOCK SERVICE    │   │     GATEWAY SERVICE     │
│                  │   │                         │
│ acquireLock()    │   │ simulateGatewayCall()   │
│ releaseLock()    │   │ • 60% SUCCESS           │
│ withLock()       │   │ • 20% DECLINED          │
│ isLocked()       │   │ • 10% TIMEOUT           │
│                  │   │ • 10% SERVER_ERROR      │
│ Redis SET NX PX  │   │                         │
│ Lua atomic       │   │  ┌─────────────────┐   │
│ release          │   │  │ CIRCUIT BREAKER  │   │
│                  │   │  │                 │   │
└────────┬─────────┘   │  │ CLOSED ──→ OPEN │   │
         │             │  │    ↑        ↓   │   │
         │             │  │ HALF_OPEN ◄─┘  │   │
         │             │  │                 │   │
         │             │  │ 5 failures/60s  │   │
         │             │  │ triggers OPEN   │   │
         │             │  └─────────────────┘   │
         │             └─────────────────────────┘
         │
         ▼
┌──────────────────────────────────────────────────────────────────────┐
│                          RETRY SERVICE                               │
│                                                                      │
│  calculateDelay()  →  min(1000 × 2^attempt + jitter, 30000) ms      │
│  isRetriable()     →  timeout / gateway error / network error        │
│  scheduleNextRetry() →  computes next retry timestamp                │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Async Processing — BullMQ Queue

```
PAYMENT SERVICE                BULLMQ                     PAYMENT WORKER
     │                                                          │
     │  enqueuePayment()         REDIS QUEUE                    │
     │ ──────────────────►  ┌──────────────────┐               │
     │                      │  payment jobs     │ ──────────►   │
     │                      │                  │               │
     │                      │  concurrency: 5   │  processPayment()
     │                      │  rate: 10/sec     │  ─────────────►
     │                      │  retry: 3x        │
     │                      │  backoff: expo    │  completed / failed
     │                      │                  │ ◄─────────────
     │                      │  retention:       │
     │                      │  24h completed    │
     │                      │   7d failed       │
     │                      └──────────────────┘
```

---

## Data Layer

```
┌─────────────────────────────────────────────────────────────────────────┐
│                            POSTGRESQL (port 5432)                       │
│                                                                         │
│  ┌────────────────────────┐   ┌─────────────────────────────────────┐  │
│  │       Payment          │   │           PaymentEvent              │  │
│  │                        │   │        (audit log)                  │  │
│  │  id           UUID PK  │   │                                     │  │
│  │  idempotencyKey UNIQUE │◄──│  paymentId    FK                    │  │
│  │  amount    DECIMAL12,2 │   │  eventType    String                │  │
│  │  currency  VARCHAR(3)  │   │  previousStatus                     │  │
│  │  status    Enum        │   │  newStatus                          │  │
│  │  customerId (indexed)  │   │  metadata     JSON                  │  │
│  │  gatewayPaymentId      │   │  createdAt                          │  │
│  │  gatewayResponse JSON  │   └─────────────────────────────────────┘  │
│  │  retryCount            │                                             │
│  │  maxRetries            │   ┌─────────────────────────────────────┐  │
│  │  nextRetryAt           │   │          WebhookEvent               │  │
│  │  errorMessage          │◄──│     (deduplication + audit)         │  │
│  │  metadata     JSON     │   │                                     │  │
│  │  createdAt / updatedAt │   │  eventId    UNIQUE                  │  │
│  └────────────────────────┘   │  eventType                          │  │
│                               │  paymentId  FK                      │  │
│  ┌────────────────────────┐   │  payload    JSON                    │  │
│  │   IdempotencyRecord    │   │  processed  Boolean                 │  │
│  │                        │   │  processedAt                        │  │
│  │  key         String PK │   └─────────────────────────────────────┘  │
│  │  response    JSON      │                                             │
│  │  statusCode  Int       │                                             │
│  │  createdAt / expiresAt │                                             │
│  └────────────────────────┘                                             │
└─────────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────┐
│                              REDIS (port 6379)                          │
│                                                                         │
│  ┌─────────────────────┐  ┌──────────────────┐  ┌──────────────────┐  │
│  │  Idempotency Cache  │  │  Distributed     │  │   BullMQ Queue   │  │
│  │                     │  │  Locks           │  │                  │  │
│  │  Key: idempotency:  │  │                  │  │  payment-queue   │  │
│  │       {key}         │  │  Key: lock:      │  │  jobs / results  │  │
│  │  TTL: 24h           │  │       payment:   │  │  retry state     │  │
│  │  Value: response    │  │       {id}       │  │                  │  │
│  │         JSON        │  │  TTL: 30s        │  │                  │  │
│  │                     │  │  Token: random   │  │                  │  │
│  │                     │  │  Lua release     │  │                  │  │
│  └─────────────────────┘  └──────────────────┘  └──────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Payment State Machine

```
                        ┌─────────┐
              (POST      │         │
             /payments)  │ PENDING │
                    ────►│         │
                         └────┬────┘
                              │ processPayment()
                              │ acquires distributed lock
                              ▼
                         ┌──────────┐
                         │          │
                         │PROCESSING│◄──── retry attempt
                         │          │
                         └────┬─────┘
                              │
                  ┌───────────┴───────────┐
                  │                       │
                  ▼ (gateway success)     ▼ (gateway failure)
             ┌─────────┐            ┌────────┐
             │         │            │        │
             │ SUCCESS │            │ FAILED │
             │(terminal)│           │        │
             └─────────┘            └───┬────┘
                                        │
                              retryCount < maxRetries?
                                   │            │
                                   ▼ YES        ▼ NO
                              Queue retry    Terminal FAILED
                              with backoff
                              delay
```

---

## Idempotency Flow (3-Layer)

```
Incoming Request
     │
     ▼
┌─────────────────────────────────────────────────────┐
│  Layer 1: Redis Check                               │
│  GET idempotency:{key}                              │
│  Hit? ──────────────────────────────► Return cached │
│  Miss? ──► Continue                                 │
└─────────────────────────────────────────────────────┘
     │
     ▼
┌─────────────────────────────────────────────────────┐
│  Layer 2: PostgreSQL Check                          │
│  SELECT FROM IdempotencyRecord WHERE key = ?        │
│  Found & not expired? ──────────────► Return stored │
│  Not found? ──► Continue                            │
└─────────────────────────────────────────────────────┘
     │
     ▼
┌─────────────────────────────────────────────────────┐
│  Layer 3: Service-Level Guard                       │
│  SELECT FROM Payment WHERE idempotencyKey = ?       │
│  Found? ──────────────────────────── Return payment │
│  Not found? ──► Create new payment                  │
└─────────────────────────────────────────────────────┘
     │
     ▼
Process & store response in Redis + DB
```

---

## Docker Compose Deployment

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        DOCKER NETWORK: payment-network                  │
│                                                                         │
│  ┌──────────────────┐   ┌───────────────────┐   ┌──────────────────┐  │
│  │   app container  │   │ postgres container │   │ redis container  │  │
│  │                  │   │                   │   │                  │  │
│  │  Node 20 Alpine  │   │  PostgreSQL 16    │   │  Redis 7 Alpine  │  │
│  │  Port: 3000      │──►│  Alpine           │   │  Port: 6379      │  │
│  │                  │   │  Port: 5432       │   │                  │  │
│  │  non-root user:  │   │                   │◄──│  Volume:         │  │
│  │  nodejs (1001)   │◄──│  Volume:          │   │  redis_data      │  │
│  │                  │   │  postgres_data    │   │                  │  │
│  │  Healthcheck:    │   │                   │   │  Healthcheck:    │  │
│  │  GET /health     │   │  Healthcheck:     │   │  redis-cli ping  │  │
│  └──────────────────┘   │  pg_isready       │   └──────────────────┘  │
│                         └───────────────────┘                          │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Request Flow — Create Payment (Happy Path)

```
Client
  │
  │  POST /api/v1/payments
  │  Headers: Idempotency-Key: abc-123
  │  Body: { amount, currency, customerId }
  │
  ▼
Middleware Pipeline
  ├─ Rate limit check (global + payment-specific)
  ├─ Idempotency check (Redis miss → DB miss → continue)
  └─ Zod schema validation
  │
  ▼
Payment Controller
  └─ calls PaymentService.createPayment()
  │
  ▼
Payment Service
  ├─ Create DB record (status: PENDING)
  ├─ Store idempotency key (Redis + DB)
  ├─ Enqueue job → BullMQ
  └─ Return 201 { payment }
  │
  ▼ (async, via BullMQ worker)
Payment Worker
  └─ calls PaymentService.processPayment()
  │
  ▼
Lock Service
  └─ acquireLock("payment:{id}", 30s TTL)
  │
  ▼
Gateway Service
  └─ simulateGatewayCall()
      ├─ Circuit Breaker check (CLOSED → proceed)
      └─ Outcome: SUCCESS (60% probability)
  │
  ▼
Payment Service
  ├─ Update DB status → SUCCESS
  ├─ Log PaymentEvent (audit)
  └─ releaseLock()
```

---

## Observability

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        WINSTON LOGGER                                   │
│                                                                         │
│  Development: human-readable  │  Production: structured JSON           │
│  timestamp + level + message  │  (ELK / Datadog / CloudWatch ready)    │
│                                                                         │
│  Typed log events:                                                      │
│  ├─ paymentCreated / paymentStatusChanged / paymentRetryScheduled      │
│  ├─ gatewayCalled / gatewayResponse / gatewayTimeout                   │
│  ├─ lockAcquired / lockReleased / lockFailed                           │
│  ├─ circuitBreakerStateChanged                                          │
│  └─ webhookReceived / webhookProcessed / webhookDuplicate              │
│                                                                         │
│  GET /health → { database, redis, circuitBreaker } status              │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Technology Stack Summary

| Layer | Technology |
|---|---|
| Runtime | Node.js ≥ 20 |
| Language | TypeScript 5 (strict) |
| HTTP Framework | Express.js 4 |
| ORM | Prisma 5 |
| Database | PostgreSQL 16 |
| Cache / Locks | Redis 7 (ioredis) |
| Job Queue | BullMQ 5 |
| Validation | Zod |
| Logging | Winston |
| API Docs | Swagger / OpenAPI |
| Testing | Jest + ts-jest |
| Containerisation | Docker + Docker Compose |
