import type { Request, Response } from 'express';
import { z } from 'zod';
import type {
  FailureDiagnostics,
  TelemetryEventInput,
} from '../lib/logger/events.js';
import type { Logger } from '../lib/logger/types.js';

const uuidSchema = z.uuid();

export type HttpCompletionEvent = Extract<
  TelemetryEventInput,
  { event: 'http_request_completed' }
>;

export type StreamEvent = Extract<
  TelemetryEventInput,
  { event: 'sync_stream_event' }
>;

export type StreamEnd = {
  outcome: Exclude<StreamEvent['outcome'], 'opened' | 'client_disconnected'>;
  reason: StreamEvent['reason'];
};

type SyncCompletion = Pick<
  HttpCompletionEvent,
  'syncOutcome' | 'pageCount' | 'documentCount' | 'hasMore'
> & {
  operation: 'sync.changes' | 'sync.mutation' | 'sync.snapshot';
  mutationId?: string;
  reason?: HttpCompletionEvent['reason'];
};

type UploadCompletion = {
  uploadId: string;
  receiptId?: string | null;
  recipeId?: string | null;
  queued: boolean;
  dispatchOutcome: NonNullable<HttpCompletionEvent['dispatchOutcome']>;
};

interface HttpCompletionContext {
  route?: HttpCompletionEvent['route'];
  reason?: HttpCompletionEvent['reason'];
  userId?: string;
  shopId?: string;
  receiptId?: string;
  recipeId?: string;
  sync?: SyncCompletion;
  upload?: UploadCompletion;
  streamOpened?: () => void;
  streamEnd?: StreamEnd;
  diagnostics?: Partial<FailureDiagnostics> &
    Pick<HttpCompletionEvent, 'databaseErrorCode' | 'sessionStoreDurationMs'>;
}

export interface HttpRequest extends Request {
  requestId: string;
  traceId: string;
  log: Logger;
  completion: HttpCompletionContext;
}

const completions = new WeakMap<object, HttpCompletionContext>();

export function initRequestCompletion(
  request: HttpRequest,
): HttpCompletionContext {
  const context: HttpCompletionContext = {};
  request.completion = context;
  completions.set(request, context);
  return context;
}

export function bindActorCompletion(request: object, actor: object): void {
  const completion = completions.get(request);
  if (completion) completions.set(actor, completion);
}

export function setSyncCompletion(actor: object, fields: SyncCompletion): void {
  const completion = completions.get(actor);
  if (completion) completion.sync = { ...completion.sync, ...fields };
}

export function setUploadCompletion(
  actor: object,
  fields: UploadCompletion,
): void {
  const completion = completions.get(actor);
  if (completion) completion.upload = fields;
}

export function markStreamOpened(request: object): void {
  completions.get(request)?.streamOpened?.();
}

export function setStreamEnd(request: object, end: StreamEnd): void {
  const completion = completions.get(request);
  if (completion) completion.streamEnd = end;
}

export function setRequestCompletionReason(
  request: object,
  reason: HttpCompletionEvent['reason'],
): void {
  const completion = completions.get(request);
  if (completion) {
    completion.reason = reason;
  }
}

export function bindRequestIdentity(
  request: object,
  identity: { userId?: string; shopId?: string },
): void {
  const completion = completions.get(request);
  if (!completion) return;
  if (identity.userId !== undefined) {
    const parsed = uuidSchema.safeParse(identity.userId);
    if (parsed.success) completion.userId = parsed.data;
  }
  if (identity.shopId !== undefined) {
    const parsed = uuidSchema.safeParse(identity.shopId);
    if (parsed.success) completion.shopId = parsed.data;
  }
}

export function bindRequestEntity(
  actor: object,
  entity: { receiptId?: string; recipeId?: string },
): void {
  const completion = completions.get(actor);
  if (!completion) return;
  if (entity.receiptId !== undefined) {
    const parsed = uuidSchema.safeParse(entity.receiptId);
    if (parsed.success) completion.receiptId = parsed.data;
  }
  if (entity.recipeId !== undefined) {
    const parsed = uuidSchema.safeParse(entity.recipeId);
    if (parsed.success) completion.recipeId = parsed.data;
  }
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
    case 403:
      return 'permission_denied';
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
