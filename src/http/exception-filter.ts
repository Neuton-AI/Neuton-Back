import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { Catch, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import {
  getDatabaseErrorCode,
  getSafeErrorDiagnostics,
  isSqlState,
  isTransientDatabaseError,
  RETRY_AFTER_SECONDS,
  SERVICE_UNAVAILABLE_CODE,
  SERVICE_UNAVAILABLE_MESSAGE,
  SessionStoreUnavailableError,
} from '../lib/dbErrors.js';
import { AppError } from '../lib/errors.js';
import { RequestValidationError } from './parse-request.js';
import type { HttpRequest } from './request-context.js';

interface ErrorResponse {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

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

function describeError(error: unknown): ErrorResponse {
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
      details: error.details,
    };
  }
  if (isTransientDatabaseError(error)) {
    return {
      status: 503,
      code: SERVICE_UNAVAILABLE_CODE,
      message: SERVICE_UNAVAILABLE_MESSAGE,
    };
  }
  if (error instanceof HttpException && error.getStatus() < 500) {
    const status = error.getStatus();
    if (status === 404) {
      return { status, code: 'NOT_FOUND', message: 'Route not found' };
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
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'Something went wrong',
  };
}

function logFailure(
  logger: HttpRequest['log'] | undefined,
  error: unknown,
  status: number,
  code: string,
) {
  const sessionStoreFailure =
    error instanceof SessionStoreUnavailableError ? error : undefined;
  const databaseCode = sessionStoreFailure
    ? sessionStoreFailure.databaseErrorCode
    : getDatabaseErrorCode(error);
  const diagnostics = getSafeErrorDiagnostics(error);
  logger?.error(
    {
      event: 'http_request_failed',
      statusCode: status,
      errorCode: code,
      errorType: diagnostics.errorType,
      sqlState: isSqlState(databaseCode) ? databaseCode : undefined,
      ...(diagnostics.pgTable && { pgTable: diagnostics.pgTable }),
      ...(diagnostics.pgColumn && { pgColumn: diagnostics.pgColumn }),
      ...(diagnostics.pgConstraint && {
        pgConstraint: diagnostics.pgConstraint,
      }),
      ...(diagnostics.pgRoutine && { pgRoutine: diagnostics.pgRoutine }),
      ...(sessionStoreFailure && {
        databaseErrorCode: sessionStoreFailure.databaseErrorCode,
        sessionStoreDurationMs: sessionStoreFailure.sessionStoreDurationMs,
      }),
      stackFrames: diagnostics.stackFrames,
    },
    'request failed',
  );
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request =
      http.getRequest<Partial<Pick<HttpRequest, 'log' | 'traceId'>>>();
    const response = http.getResponse<Response>();
    const { status, code, message, details } = describeError(error);

    if (status === 503 && !(error instanceof AppError)) {
      response.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
    }
    if (status >= 500) logFailure(request.log, error, status, code);
    response
      .status(status)
      .json({ error: { code, message, details, traceId: request.traceId } });
  }
}
