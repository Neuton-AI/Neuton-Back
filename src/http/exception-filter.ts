import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { Catch, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import {
  isTransientDatabaseError,
  RETRY_AFTER_SECONDS,
  SERVICE_UNAVAILABLE_CODE,
  SERVICE_UNAVAILABLE_MESSAGE,
  SessionStoreUnavailableError,
} from '../lib/dbErrors.js';
import {
  AppError,
  INTERNAL_ERROR_CODE,
  INTERNAL_ERROR_MESSAGE,
} from '../lib/errors.js';
import { getSafeErrorDiagnostics } from '../lib/logger/diagnostics.js';
import { RequestValidationError } from './parse-request.js';
import {
  getMatchedRoute,
  type HttpRequest,
  reasonForStatus,
  sendDiagnosticError,
} from './request-context.js';

interface ErrorResponse {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  retryAfter?: number;
}

const unexpectedError = {
  status: 500,
  code: INTERNAL_ERROR_CODE,
  message: INTERNAL_ERROR_MESSAGE,
};

function describeBodyParserStatus(status: unknown): ErrorResponse | undefined {
  switch (status) {
    case 413:
      return {
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body too large',
      };
    case 400:
      return {
        status: 400,
        code: 'BAD_REQUEST',
        message: 'Invalid request body',
      };
    case 415:
      return {
        status: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Unsupported request encoding',
      };
    default:
      return undefined;
  }
}

function appErrorRetryAfter(error: AppError): number | undefined {
  if (error.statusCode !== 429) return undefined;
  if (typeof error.details !== 'object' || error.details === null) {
    return undefined;
  }
  if (!('retryAfterSeconds' in error.details)) return undefined;
  return typeof error.details.retryAfterSeconds === 'number'
    ? error.details.retryAfterSeconds
    : undefined;
}

function describeError(error: unknown, matched: boolean): ErrorResponse {
  if (error instanceof ZodError) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid request',
      details:
        error instanceof RequestValidationError ? error.details : error.issues,
    };
  }
  if (error instanceof AppError) {
    return {
      status: error.statusCode,
      code: error.code,
      message: error.message,
      details: error.statusCode < 500 ? error.details : undefined,
      retryAfter: appErrorRetryAfter(error),
    };
  }
  if (isTransientDatabaseError(error)) {
    return {
      status: 503,
      code: SERVICE_UNAVAILABLE_CODE,
      message: SERVICE_UNAVAILABLE_MESSAGE,
      retryAfter: RETRY_AFTER_SECONDS,
    };
  }
  if (error instanceof HttpException && error.getStatus() < 500) {
    const status = error.getStatus();
    if (status === 404) {
      return {
        status,
        code: 'NOT_FOUND',
        message: matched ? 'Resource not found' : 'Route not found',
      };
    }
    const mapped = describeBodyParserStatus(status);
    if (mapped) {
      return mapped;
    }
    return { status, code: 'REQUEST_ERROR', message: error.message };
  }
  if (error instanceof Error && 'status' in error) {
    const mapped = describeBodyParserStatus(error.status);
    if (mapped) {
      return mapped;
    }
  }
  return unexpectedError;
}

function failureDiagnostics(
  error: unknown,
  { code, retryAfter }: ErrorResponse,
) {
  const sessionStoreFailure = getSessionStoreFailure(error);
  const retryable =
    retryAfter !== undefined || sessionStoreFailure !== undefined;
  return {
    ...getSafeErrorDiagnostics(error, {
      operation: 'http.request',
      errorCode: code,
      ...(retryable && { retryable, errorCategory: 'database' }),
    }),
    ...(sessionStoreFailure && {
      databaseErrorCode: sessionStoreFailure.databaseErrorCode,
      sessionStoreDurationMs: sessionStoreFailure.sessionStoreDurationMs,
    }),
  };
}

function getSessionStoreFailure(error: unknown) {
  try {
    return error instanceof SessionStoreUnavailableError ? error : undefined;
  } catch {
    return undefined;
  }
}

function safeResponse(error: unknown, matched: boolean): ErrorResponse {
  try {
    return describeError(error, matched);
  } catch {
    return unexpectedError;
  }
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<HttpRequest>();
    const response = http.getResponse<Response>();
    if (
      response.destroyed ||
      response.writableEnded ||
      (request.destroyed && !request.complete)
    ) {
      return;
    }

    const matched = getMatchedRoute(request) !== undefined;
    const failure = safeResponse(error, matched);
    const { status, code, retryAfter } = failure;
    request.completion.reason ??= reasonForStatus(status, matched);
    request.completion.diagnostics =
      status >= 500 ? failureDiagnostics(error, failure) : { errorCode: code };

    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
    }
    sendDiagnosticError(request.requestId, response, failure);
  }
}
