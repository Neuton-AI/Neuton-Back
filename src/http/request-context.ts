import type { Request, Response } from 'express';
import type {
  FailureDiagnostics,
  TelemetryEventInput,
} from '../lib/logger/events.js';
import type { Logger } from '../lib/logger/types.js';

export type HttpCompletionEvent = Extract<
  TelemetryEventInput,
  { event: 'http_request_completed' }
>;

interface HttpCompletionContext {
  route?: HttpCompletionEvent['route'];
  reason?: HttpCompletionEvent['reason'];
  diagnostics?: Partial<FailureDiagnostics> &
    Pick<HttpCompletionEvent, 'databaseErrorCode' | 'sessionStoreDurationMs'>;
}

export interface HttpRequest extends Request {
  requestId: string;
  traceId: string;
  log: Logger;
  completion: HttpCompletionContext;
}

export function getMatchedRoute(request: Request): unknown {
  const route: unknown = request.route;
  return route && typeof route === 'object' && 'path' in route
    ? route.path
    : undefined;
}

export function reasonForStatus(
  status: number,
  matched: boolean,
): HttpCompletionEvent['reason'] {
  if (status >= 500) {
    return status === 503 ? 'dependency_unavailable' : 'unexpected_error';
  }
  switch (status) {
    case 400:
    case 413:
    case 415:
    case 422:
      return 'invalid_input';
    case 404:
      return matched ? 'resource_not_found' : 'route_not_found';
    case 409:
      return 'conflict';
    case 429:
      return 'rate_limited';
    default:
      return status >= 400 ? 'unknown' : 'none';
  }
}

export function sendDiagnosticError(
  diagnosticId: string,
  response: Response,
  {
    status,
    code,
    message,
    details,
  }: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  },
): void {
  response.status(status).json({
    error: { code, message, diagnosticId, details },
  });
}
