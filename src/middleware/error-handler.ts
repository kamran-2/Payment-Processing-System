import { Request, Response, NextFunction } from 'express';
import { AppError, ValidationError, WebhookDeduplicationError } from '../utils/errors';
import { logger } from '../utils/logger';

interface ErrorResponse {
  success: false;
  error: {
    message: string;
    code: string;
    details?: unknown;
  };
}

function getErrorCode(error: AppError): string {
  return error.constructor.name
    .replace(/Error$/, '')
    .replace(/([A-Z])/g, '_$1')
    .toUpperCase()
    .replace(/^_/, '');
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(
  error: Error,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  // Webhook deduplication is a "success" (200) even though it's thrown as an error
  if (error instanceof WebhookDeduplicationError) {
    res.status(200).json({
      success: true,
      message: error.message,
      duplicate: true,
    });
    return;
  }

  if (error instanceof AppError) {
    const response: ErrorResponse = {
      success: false,
      error: {
        message: error.message,
        code: getErrorCode(error),
        details: error instanceof ValidationError ? error.details : undefined,
      },
    };

    if (error.statusCode >= 500) {
      logger.error('Operational error', {
        error: error.message,
        statusCode: error.statusCode,
        stack: error.stack,
        path: req.path,
        method: req.method,
      });
    } else {
      logger.warn('Client error', {
        error: error.message,
        statusCode: error.statusCode,
        path: req.path,
        method: req.method,
      });
    }

    res.status(error.statusCode).json(response);
    return;
  }

  // Unexpected / programming errors
  logger.error('Unexpected error', {
    error: error.message,
    stack: error.stack,
    path: req.path,
    method: req.method,
  });

  res.status(500).json({
    success: false,
    error: {
      message: 'An unexpected error occurred',
      code: 'INTERNAL_SERVER_ERROR',
    },
  });
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    success: false,
    error: {
      message: `Route not found: ${req.method} ${req.path}`,
      code: 'NOT_FOUND',
    },
  });
}
