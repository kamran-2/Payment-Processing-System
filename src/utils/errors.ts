export class AppError extends Error {
  public readonly statusCode: number;
  public readonly isOperational: boolean;

  constructor(message: string, statusCode: number, isOperational = true) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class PaymentNotFoundError extends AppError {
  constructor(paymentId: string) {
    super(`Payment not found: ${paymentId}`, 404);
  }
}

export class PaymentAlreadyProcessedError extends AppError {
  constructor(paymentId: string, status: string) {
    super(`Payment ${paymentId} is already in terminal state: ${status}`, 409);
  }
}

export class InvalidStateTransitionError extends AppError {
  constructor(from: string, to: string) {
    super(`Invalid state transition from ${from} to ${to}`, 409);
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(key: string) {
    super(`Idempotency key conflict: a different request used key ${key}`, 409);
  }
}

export class GatewayError extends AppError {
  public readonly code: string;
  public readonly retriable: boolean;

  constructor(message: string, code: string, retriable: boolean) {
    super(message, 502);
    this.code = code;
    this.retriable = retriable;
  }
}

export class GatewayTimeoutError extends AppError {
  public readonly retriable = true;

  constructor() {
    super('Payment gateway timed out', 504);
  }
}

export class CircuitOpenError extends AppError {
  constructor(service: string) {
    super(`Circuit breaker is OPEN for service: ${service}. Requests are being fast-failed.`, 503);
  }
}

export class LockAcquisitionError extends AppError {
  constructor(resource: string) {
    super(`Could not acquire distributed lock for resource: ${resource}. Payment may be processing concurrently.`, 409);
  }
}

export class ValidationError extends AppError {
  public readonly details: unknown;

  constructor(message: string, details?: unknown) {
    super(message, 422);
    this.details = details;
  }
}

export class WebhookDeduplicationError extends AppError {
  constructor(eventId: string) {
    super(`Webhook event already processed: ${eventId}`, 200);
  }
}

export class RateLimitError extends AppError {
  constructor() {
    super('Too many requests, please try again later.', 429);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function isRetriableError(error: unknown): boolean {
  if (error instanceof GatewayError) return error.retriable;
  if (error instanceof GatewayTimeoutError) return true;
  return false;
}
