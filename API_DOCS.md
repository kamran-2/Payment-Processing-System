# Payment Processing System — API Reference

**Base URL:** `http://localhost:3000`
**API version prefix:** `/api/v1`
**Content-Type:** `application/json` (all requests and responses)

---

## Table of Contents

1. [Global Headers](#global-headers)
2. [Rate Limits](#rate-limits)
3. [Response Envelope](#response-envelope)
4. [Error Responses](#error-responses)
5. [Payment Object](#payment-object)
6. [State Machine](#state-machine)
7. [Endpoints](#endpoints)
   - [GET /health](#get-health)
   - [POST /api/v1/payments](#post-apiv1payments)
   - [GET /api/v1/payments](#get-apiv1payments)
   - [GET /api/v1/payments/:id](#get-apiv1paymentsid)
   - [POST /api/v1/payments/:id/retry](#post-apiv1paymentsidretry)
   - [POST /api/v1/webhooks/payment](#post-apiv1webhookspayment)

---

## Global Headers

| Header | Required on | Description |
|--------|-------------|-------------|
| `Content-Type: application/json` | All write requests | Body must be JSON |
| `Idempotency-Key: <string>` | `POST /api/v1/payments` | Unique key per payment attempt (UUID recommended). Mandatory — missing key returns 400. |

### Idempotency behaviour

The system uses a **3-layer idempotency** strategy:

1. **Redis cache (Layer 1)** — hot path, 24-hour TTL.
2. **PostgreSQL fallback (Layer 2)** — used when the Redis entry has expired. Response is restored to Redis automatically.
3. **Service-level guard (Layer 3)** — `createPayment` checks the DB for an existing record with the same `idempotencyKey` and returns it without creating a duplicate.

When a cached response is returned (layers 1 or 2) the response includes the extra header:

```
Idempotency-Replayed: true
```

Records are **immutable** — the first response stored for a key is always the one replayed.

---

## Rate Limits

| Scope | Limit | Window | Applies to |
|-------|-------|--------|------------|
| Global | 100 requests | 15 minutes per IP | All routes except `/health` |
| Payment creation | 20 requests | 15 minutes per IP | `POST /api/v1/payments` only |

Rate-limited requests receive HTTP **429** (see [Error Responses](#error-responses)).

---

## Response Envelope

Every response (success or error) follows the same outer shape:

```jsonc
// Success
{
  "success": true,
  "data": { ... }         // present on single-resource responses
}

// Success — list
{
  "success": true,
  "data": [ ... ],
  "meta": {
    "total": 42,
    "page": 1,
    "limit": 20,
    "totalPages": 3
  }
}

// Error
{
  "success": false,
  "error": {
    "message": "Human-readable description",
    "code": "ERROR_CODE",       // machine-readable constant
    "details": { ... }          // optional — Zod field errors etc.
  }
}
```

---

## Error Responses

| HTTP | Code constant | When |
|------|--------------|------|
| 400 | `MISSING_IDEMPOTENCY_KEY` | `Idempotency-Key` header absent on `POST /payments` |
| 404 | `PAYMENT_NOT_FOUND` | Payment ID does not exist |
| 409 | `PAYMENT_ALREADY_PROCESSED` | Payment is already in a terminal state (`SUCCESS`) |
| 409 | `INVALID_STATE_TRANSITION` | Requested transition is not allowed by the state machine |
| 409 | `LOCK_ACQUISITION_ERROR` | Payment is already being processed concurrently |
| 409 | `IDEMPOTENCY_CONFLICT` | A different request payload used the same idempotency key |
| 422 | `VALIDATION_ERROR` | Request body / query failed Zod validation |
| 429 | `RATE_LIMIT_EXCEEDED` | Too many requests within the time window |
| 500 | `INTERNAL_ERROR` | Unexpected server error |
| 502 | `GATEWAY_ERROR` | Payment gateway returned an error |
| 503 | `CIRCUIT_OPEN` | Circuit breaker is OPEN — gateway is temporarily unavailable |
| 504 | `GATEWAY_TIMEOUT` | Gateway did not respond within 5 seconds |

**Example 422 body:**

```json
{
  "success": false,
  "error": {
    "message": "Validation failed",
    "code": "VALIDATION_ERROR",
    "details": {
      "amount": ["Amount must be greater than 0"],
      "currency": ["String must contain exactly 3 character(s)"]
    }
  }
}
```

---

## Payment Object

Returned as `data` on single-payment responses and as array items on list responses.

```jsonc
{
  "id": "clxyz...",                      // cuid — primary key
  "idempotencyKey": "uuid-v4-here",      // echoed from request header
  "amount": "99.99",                     // decimal string (2 dp max)
  "currency": "USD",                     // ISO 4217, 3 chars, uppercase
  "status": "PENDING",                   // see State Machine section
  "description": "Order #1234",          // nullable
  "customerId": "cust_abc",              // nullable
  "gatewayPaymentId": "gw_pay_xyz",      // nullable — set after gateway call
  "gatewayResponse": { ... },            // raw gateway JSON — nullable
  "retryCount": 0,                       // number of automatic retries so far
  "maxRetries": 3,                       // maximum automatic retries allowed (default 3)
  "nextRetryAt": null,                   // ISO timestamp — set when retry is scheduled
  "errorMessage": null,                  // last failure reason — nullable
  "metadata": { "orderId": "ord_1" },    // arbitrary key-value — nullable
  "createdAt": "2026-05-05T10:00:00.000Z",
  "updatedAt": "2026-05-05T10:00:05.000Z"
}
```

---

## State Machine

```
  PENDING
     │
     ▼
PROCESSING ──► SUCCESS  (terminal)
     │
     ▼
  FAILED ──► PROCESSING  (retry path — either automatic or manual)
```

| From | Allowed transitions |
|------|---------------------|
| `PENDING` | `PROCESSING` |
| `PROCESSING` | `SUCCESS`, `FAILED` |
| `FAILED` | `PROCESSING` (retry only) |
| `SUCCESS` | — (terminal, no further transitions) |

---

## Endpoints

---

### GET /health

Checks connectivity to PostgreSQL and Redis, and returns circuit breaker stats.

**Authentication:** None  
**Rate limit:** Exempt from global limiter

#### Response `200 OK` — all services healthy

```json
{
  "status": "ok",
  "timestamp": "2026-05-05T10:00:00.000Z",
  "services": {
    "database": "ok",
    "redis": "ok"
  },
  "circuitBreaker": {
    "state": "CLOSED",
    "failureCount": 0,
    "lastFailureAt": null,
    "nextAttemptAt": null
  }
}
```

#### Response `503 Service Unavailable` — degraded

```json
{
  "status": "degraded",
  "timestamp": "2026-05-05T10:00:00.000Z",
  "services": {
    "database": "error",
    "redis": "ok"
  },
  "circuitBreaker": {
    "state": "OPEN",
    "failureCount": 5,
    "lastFailureAt": "2026-05-05T09:59:00.000Z",
    "nextAttemptAt": "2026-05-05T10:00:00.000Z"
  }
}
```

---

### POST /api/v1/payments

Create a new payment. The payment is initially stored as `PENDING` and then processed asynchronously via a BullMQ worker.

**Rate limit:** 20 requests / 15 min per IP (in addition to the global 100/15 min)

#### Required headers

```
Idempotency-Key: <unique-string>
Content-Type: application/json
```

#### Request body

| Field | Type | Required | Constraints | Default |
|-------|------|----------|-------------|---------|
| `amount` | string | Yes | Positive decimal, max 2 decimal places. e.g. `"99.99"` | — |
| `currency` | string | No | Exactly 3 characters, ISO 4217. Auto-uppercased. | `"USD"` |
| `description` | string | No | Max 500 characters | — |
| `customerId` | string | No | Max 100 characters | — |
| `metadata` | object | No | Arbitrary key-value pairs | — |
| `maxRetries` | integer | No | 0–10. Controls automatic retry attempts on gateway failure | `3` |

```json
{
  "amount": "99.99",
  "currency": "USD",
  "description": "Order #1234",
  "customerId": "cust_abc123",
  "metadata": {
    "orderId": "ord_001",
    "productId": "prod_xyz"
  },
  "maxRetries": 3
}
```

#### Response `201 Created` — new payment

```json
{
  "success": true,
  "data": {
    "id": "clxyz1234567890",
    "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
    "amount": "99.99",
    "currency": "USD",
    "status": "PENDING",
    "description": "Order #1234",
    "customerId": "cust_abc123",
    "gatewayPaymentId": null,
    "gatewayResponse": null,
    "retryCount": 0,
    "maxRetries": 3,
    "nextRetryAt": null,
    "errorMessage": null,
    "metadata": { "orderId": "ord_001", "productId": "prod_xyz" },
    "createdAt": "2026-05-05T10:00:00.000Z",
    "updatedAt": "2026-05-05T10:00:00.000Z"
  }
}
```

#### Response `201 Created` — replayed (same idempotency key reused)

Header added: `Idempotency-Replayed: true`  
Body is identical to the original response — no new payment is created.

#### Error responses

| Status | When |
|--------|------|
| 400 | `Idempotency-Key` header is missing |
| 409 | Payment for this key is already in a terminal state (`SUCCESS`) |
| 422 | Request body fails validation |
| 429 | Rate limit exceeded |
| 502 | Gateway returned a non-retriable error |
| 503 | Circuit breaker is OPEN |
| 504 | Gateway timed out |

---

### GET /api/v1/payments

List payments with optional filtering and cursor-based pagination.

**Rate limit:** Global 100/15 min

#### Query parameters

| Parameter | Type | Required | Constraints | Default |
|-----------|------|----------|-------------|---------|
| `status` | string | No | `PENDING` \| `PROCESSING` \| `SUCCESS` \| `FAILED` | — (all statuses) |
| `customerId` | string | No | Filter by customer | — |
| `page` | integer | No | Must be ≥ 1 | `1` |
| `limit` | integer | No | 1–100 | `20` |

```
GET /api/v1/payments?status=SUCCESS&customerId=cust_abc123&page=2&limit=10
```

#### Response `200 OK`

```json
{
  "success": true,
  "data": [
    {
      "id": "clxyz1234567890",
      "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
      "amount": "99.99",
      "currency": "USD",
      "status": "SUCCESS",
      "description": "Order #1234",
      "customerId": "cust_abc123",
      "gatewayPaymentId": "gw_pay_abc",
      "gatewayResponse": { "outcome": "SUCCESS" },
      "retryCount": 0,
      "maxRetries": 3,
      "nextRetryAt": null,
      "errorMessage": null,
      "metadata": {},
      "createdAt": "2026-05-05T10:00:00.000Z",
      "updatedAt": "2026-05-05T10:00:05.000Z"
    }
  ],
  "meta": {
    "total": 1,
    "page": 2,
    "limit": 10,
    "totalPages": 1
  }
}
```

#### Error responses

| Status | When |
|--------|------|
| 422 | Invalid `status` value or non-integer `page`/`limit` |
| 429 | Rate limit exceeded |

---

### GET /api/v1/payments/:id

Retrieve a single payment by its ID.

**Rate limit:** Global 100/15 min

#### Path parameter

| Parameter | Type | Description |
|-----------|------|-------------|
| `id` | string | Payment cuid (`id` field from the payment object) |

```
GET /api/v1/payments/clxyz1234567890
```

#### Response `200 OK`

```json
{
  "success": true,
  "data": {
    "id": "clxyz1234567890",
    "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
    "amount": "99.99",
    "currency": "USD",
    "status": "FAILED",
    "description": "Order #1234",
    "customerId": "cust_abc123",
    "gatewayPaymentId": null,
    "gatewayResponse": { "outcome": "TIMEOUT" },
    "retryCount": 2,
    "maxRetries": 3,
    "nextRetryAt": "2026-05-05T10:05:00.000Z",
    "errorMessage": "Payment gateway timed out",
    "metadata": {},
    "createdAt": "2026-05-05T10:00:00.000Z",
    "updatedAt": "2026-05-05T10:02:00.000Z"
  }
}
```

#### Error responses

| Status | When |
|--------|------|
| 404 | No payment with the given ID exists |
| 429 | Rate limit exceeded |

---

### POST /api/v1/payments/:id/retry

Manually trigger a retry for a payment that is in the `FAILED` state and has not yet exhausted its `maxRetries` count. The payment status is reset to `PENDING` and a new processing job is enqueued.

**Rate limit:** Global 100/15 min

#### Path parameter

| Parameter | Type | Description |
|-----------|------|-------------|
| `id` | string | Payment cuid |

```
POST /api/v1/payments/clxyz1234567890/retry
```

No request body needed.

#### Response `200 OK`

```json
{
  "success": true,
  "message": "Payment retry queued successfully",
  "data": {
    "id": "clxyz1234567890",
    "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
    "amount": "99.99",
    "currency": "USD",
    "status": "PENDING",
    "description": "Order #1234",
    "customerId": "cust_abc123",
    "gatewayPaymentId": null,
    "gatewayResponse": null,
    "retryCount": 2,
    "maxRetries": 3,
    "nextRetryAt": null,
    "errorMessage": null,
    "metadata": {},
    "createdAt": "2026-05-05T10:00:00.000Z",
    "updatedAt": "2026-05-05T10:05:00.000Z"
  }
}
```

#### Error responses

| Status | When |
|--------|------|
| 404 | Payment not found |
| 409 | Payment is not in `FAILED` state, or `retryCount >= maxRetries` |
| 429 | Rate limit exceeded |

---

### POST /api/v1/webhooks/payment

Receive a webhook event from the payment gateway. Events are deduplicated by `eventId` (unique DB constraint). The endpoint uses a `SELECT FOR UPDATE NOWAIT` lock to prevent race conditions when concurrent events arrive for the same payment.

**Rate limit:** Global 100/15 min

#### Request body

| Field | Type | Required | Constraints |
|-------|------|----------|-------------|
| `eventId` | string | Yes | 1–255 chars. Must be globally unique per event. |
| `eventType` | string | Yes | 1–100 chars. e.g. `payment.succeeded` |
| `paymentId` | string | No | Internal payment ID to update |
| `gatewayPaymentId` | string | No | Gateway's own payment reference |
| `status` | string | No | Gateway status string (see mapping table below) |
| `metadata` | object | No | Arbitrary key-value pairs |
| `timestamp` | string | Yes | ISO 8601 datetime string |

#### Gateway status mapping

| Gateway `status` value | Maps to internal `PaymentStatus` |
|------------------------|----------------------------------|
| `success` | `SUCCESS` |
| `succeeded` | `SUCCESS` |
| `approved` | `SUCCESS` |
| `captured` | `SUCCESS` |
| `declined` | `FAILED` |
| `failed` | `FAILED` |
| `cancelled` | `FAILED` |
| `canceled` | `FAILED` |
| anything else | No payment update (event recorded only) |

```json
{
  "eventId": "evt_abc123xyz",
  "eventType": "payment.succeeded",
  "paymentId": "clxyz1234567890",
  "gatewayPaymentId": "gw_pay_abc",
  "status": "succeeded",
  "metadata": {
    "processorRef": "proc_999"
  },
  "timestamp": "2026-05-05T10:00:05.000Z"
}
```

#### Response `200 OK` — processed

```json
{
  "success": true,
  "data": {
    "processed": true,
    "duplicate": false,
    "paymentId": "clxyz1234567890",
    "message": "Webhook processed successfully"
  }
}
```

#### Response `200 OK` — duplicate event (already seen `eventId`)

```json
{
  "success": true,
  "data": {
    "processed": false,
    "duplicate": true,
    "message": "Webhook event already processed: evt_abc123xyz"
  }
}
```

#### Response `200 OK` — processed but transition ignored (invalid or same state)

```json
{
  "success": true,
  "data": {
    "processed": false,
    "duplicate": false,
    "paymentId": "clxyz1234567890",
    "message": "Ignored: invalid transition SUCCESS → FAILED"
  }
}
```

#### Response `200 OK` — no paymentId (system event)

```json
{
  "success": true,
  "data": {
    "processed": true,
    "duplicate": false,
    "message": "Webhook recorded (no payment ID)"
  }
}
```

#### Error responses

| Status | When |
|--------|------|
| 404 | `paymentId` is provided but no matching payment exists in the DB |
| 422 | Payload fails validation (missing `eventId`, invalid `timestamp`, etc.) |
| 429 | Rate limit exceeded |

---

## Background Processing

Payments are not synchronously processed by the gateway. After `POST /api/v1/payments` returns `201 PENDING`, a **BullMQ** job is enqueued. A background worker:

1. Acquires a distributed Redis lock (`SET NX PX 30000`) to prevent concurrent processing of the same payment.
2. Calls the simulated payment gateway (5 s timeout, `Promise.race`).
3. Transitions the payment to `SUCCESS` or `FAILED`.
4. On failure schedules an automatic retry with exponential backoff: `min(1000 × 2ⁿ + jitter, 30 000) ms`.

Automatic retries stop when `retryCount >= maxRetries`. Manual retry via `POST /payments/:id/retry` is still available after that.

---

## Circuit Breaker

The gateway call is protected by an in-memory circuit breaker with three states:

| State | Behaviour |
|-------|-----------|
| `CLOSED` | All requests pass through (normal operation) |
| `OPEN` | All requests are fast-failed with `503` immediately |
| `HALF_OPEN` | A single probe request is allowed through; success → `CLOSED`, failure → `OPEN` |

The breaker opens after **5 consecutive failures** within a **60-second window**. It attempts recovery after a cooldown period.
