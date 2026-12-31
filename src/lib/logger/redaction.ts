import { Buffer } from 'node:buffer';
import { isNativeError, isProxy } from 'node:util/types';
import { z } from 'zod';
import { getSafeDatabaseErrorCode } from '../dbErrors.js';
import {
  getSafeErrorDiagnostics,
  isApplicationFrameFile,
} from './diagnostics.js';
import {
  failureDiagnosticsSchema,
  MAX_ARRAY_LENGTH,
  MAX_EVENT_BYTES,
  safeFrameSchema,
  type TelemetryEvent,
} from './events.js';
import type { LogMeta } from './types.js';

const legacyEvents = new Set([
  'api_started',
  'api_start_failed',
  'api_shutdown',
  'http_request_completed',
  'http_request_failed',
  'billing_checkout_stuck',
  'billing_event_failed',
  'billing_reservation_abandoned',
  'catalog_audit_failed',
  'category_created',
  'document_preview_failed',
  'document_processing_committed',
  'extraction_number_normalized',
  'google_auth_disabled',
  'google_callback',
  'google_link_completed',
  'google_sign_in_completed',
  'google_unlink_completed',
  'password_added',
  'order_audit_failed',
  'order_create_retry',
  'order_created',
  'order_delivered',
  'order_review_rejected',
  'receipt_audit_failed',
  'receipt_processed',
  'receipt_updated',
  'recipe_archived',
  'recipe_conversion',
  'recipe_created',
  'recipe_updated',
  'recipe_verified',
  'session_cleanup_failed',
  'session_created',
  'session_renewed',
  'session_replaced',
  'session_revoked',
  'sessions_revoked',
  'shop_audit_failed',
  'shop_created',
  'shop_updated',
  'shop_delete_rejected',
  'shop_deleted',
  'storage_cleanup_deleted',
  'storage_cleanup_dispatch_failed',
  'storage_cleanup_retry',
  'supermarket_search_failed',
  'sync_commit_effect_failed',
  'sync_listener_unavailable',
  'sync_mutation_completed',
  'sync_transaction_retry',
  'upload_dispatch_completed',
]);

const legacyMessages = new Map([
  ['job started', 'worker_job_started'],
  ['receipt extracted, awaiting verification', 'document_processing_committed'],
  ['job completed', 'worker_job_completed'],
  ['job done', 'worker_job_done'],
  ['job failed', 'worker_job_failed'],
  ['could not check failed job state', 'worker_job_state_failed'],
  ['worker error', 'worker_error'],
  ['neuton vision worker ready', 'worker_ready'],
  ['circuit breaker open, failing fast', 'worker_circuit_open'],
  ['abandoned upload holds released', 'upload_holds_released'],
  ['upload hold cleanup failed', 'upload_hold_cleanup_failed'],
  ['could not record terminal failure', 'terminal_failure_record_failed'],
  ['gemini model call succeeded', 'gemini_call_succeeded'],
  ['gemini model failed, trying the next model', 'gemini_call_retry'],
  ['Paddle billing read will retry', 'billing_read_retry'],
  ['Paddle billing sweep failed', 'billing_sweep_failed'],
]);

const reviewedOperations = new Set([
  'auth.access',
  'billing.checkout',
  'billing.downgrade',
  'billing.portal',
  'billing.preview',
  'billing.read',
  'billing.reconcile',
  'billing.upgrade',
  'billing.webhook',
  'catalog.lookup',
  'document.convert',
  'document.delete',
  'document.download',
  'document.inspect',
  'document.extract',
  'document.sign',
  'document.upload',
  'http.request',
  'identity.check_origin',
  'media.enqueue',
  'order.create',
  'order.deliver',
  'order.edit',
  'order.sync_mutation',
  'processing.record_failure',
  'quota.release',
  'quota.settle',
  'quota.sweep',
  'receipt.claim',
  'receipt.commit',
  'receipt.download',
  'receipt.edit',
  'receipt.enrich',
  'receipt.extract',
  'receipt.failure',
  'receipt.get',
  'receipt.normalize',
  'receipt.preview',
  'receipt.process',
  'receipt.save',
  'receipt.verify',
  'recipe.archive',
  'recipe.claim',
  'recipe.commit',
  'recipe.create',
  'recipe.download',
  'recipe.edit',
  'recipe.enrich',
  'recipe.extract',
  'recipe.failure',
  'recipe.normalize',
  'recipe.preview',
  'recipe.process',
  'recipe.save',
  'recipe.verify',
  'shop.create',
  'shop.update',
  'storage.cleanup',
  'sync.changes',
  'sync.mutation',
  'sync.snapshot',
  'sync.stream',
  'sync.stream.setup',
  'sync.stream.lifetime',
  'transaction.begin',
  'transaction.commit',
  'upload.complete',
  'upload.dispatch',
  'worker.cleanup',
  'worker.job',
  'worker.job_state',
  'worker.run',
]);

const billingStages = new Set([
  'ingress',
  'claim',
  'application',
  'reconciliation',
  'recovery',
]);

const reviewedModels = new Set([
  'gemini-3-flash-preview',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-a4b-it',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-helium',
]);

const applicationCodes = new Set([
  'AUDIT_WRITE_FAILED',
  'BAD_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'INTERNAL_ERROR',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'REQUEST_ERROR',
  'UNAUTHORIZED',
  'UNSUPPORTED_MEDIA_TYPE',
  'ORDER_REVIEW_REQUIRED',
  'POST_COMMIT_FAILED',
  'NO_AVAILABLE_ITEMS',
  'QUOTA_RELEASE_FAILED',
  'SERVICE_UNAVAILABLE',
  'SUPERMARKET_UNAVAILABLE',
  'VALIDATION_ERROR',
]);
const errorTypes = new Set([
  'AppError',
  'AggregateError',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'null',
  'undefined',
  'boolean',
  'number',
  'bigint',
  'string',
  'symbol',
  'function',
  'object',
]);
const upstreamCodes = new Set([
  'UNSUPPORTED_COUNTRY',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'INVALID_API_KEY',
  'API_KEY_REVOKED',
  'API_KEY_EXPIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
]);

const count = z.int().nonnegative();
const duration = z.number().nonnegative();
const status = z.int().min(100).max(599);
const legacyFields = {
  attempt: z.int().positive(),
  circuitState: z.enum(['closed', 'open', 'half_open']),
  concurrency: count,
  count,
  durationMs: duration,
  failureCount: count,
  kind: z.enum(['receipt', 'recipe', 'order']),
  port: z.int().min(1).max(65535),
  queryType: z.enum(['sku', 'name']),
  queue: z.literal('neuton-media'),
  queued: z.boolean(),
  reason: z.enum([
    'targeted',
    'current',
    'http',
    'timeout',
    'network',
    'response',
    'invalid_query',
  ]),
  retryAfterSeconds: count,
  sessionStoreDurationMs: duration,
  signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP']),
  statusCode: status,
  upstreamStatus: status,
};

function readLogField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || isProxy(value)) return;
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (field && Object.hasOwn(field, 'value')) return field.value;
  return undefined;
}

function readScalar(
  value: unknown,
  key: string,
): string | number | boolean | undefined {
  const field = readLogField(value, key);
  if (
    typeof field === 'string' ||
    typeof field === 'number' ||
    typeof field === 'boolean'
  ) {
    return field;
  }
  return undefined;
}

function approvedString(
  value: unknown,
  allowed: ReadonlySet<string>,
): string | undefined {
  if (typeof value === 'string' && allowed.has(value)) return value;
  return undefined;
}

function safeCode(value: unknown): string | undefined {
  return (
    approvedString(value, applicationCodes) ?? getSafeDatabaseErrorCode(value)
  );
}

function safeArray(value: unknown, limit: number): unknown[] | undefined {
  if (isProxy(value) || !Array.isArray(value) || value.length > limit) return;
  return Array.from({ length: value.length }, (_, index) =>
    readLogField(value, String(index)),
  );
}

function diagnostics(value: unknown): LogMeta {
  const read = (key: string) => readLogField(value, key);
  const fields: LogMeta = {};
  const errorType = approvedString(read('errorType'), errorTypes);
  const errorCode = safeCode(read('errorCode'));
  if (errorType) fields.errorType = errorType;
  if (errorCode) fields.errorCode = errorCode;

  const fingerprint = read('fingerprint');
  if (typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint)) {
    fields.fingerprint = fingerprint;
  }
  const schema = failureDiagnosticsSchema.shape;
  for (const key of [
    'sqlState',
    'errorCategory',
    'retryable',
    'causesTruncated',
    'causeTruncationReason',
    'omittedCauseCount',
    'rootCauseKnown',
  ] as const) {
    const candidate = readScalar(value, key);
    if (candidate === undefined) continue;
    const parsed = schema[key].safeParse(candidate);
    if (parsed.success && parsed.data !== undefined) fields[key] = parsed.data;
  }

  const causes = safeArray(read('causes'), 5);
  if (causes) {
    fields.causes = causes.flatMap((cause) => {
      const type = approvedString(readLogField(cause, 'errorType'), errorTypes);
      if (!type) return [];
      const code = getSafeDatabaseErrorCode(readLogField(cause, 'errorCode'));
      const sqlState = schema.sqlState.safeParse(readScalar(cause, 'sqlState'));
      return [
        {
          errorType: type,
          ...(code && { errorCode: code }),
          ...(sqlState.success && sqlState.data && { sqlState: sqlState.data }),
        },
      ];
    });
  }

  const frames = safeArray(read('stackFrames'), MAX_ARRAY_LENGTH);
  if (frames) {
    const safeFrames = frames.flatMap((frame) => {
      const parsed = safeFrameSchema.safeParse({
        file: readScalar(frame, 'file'),
        line: readScalar(frame, 'line'),
        column: readScalar(frame, 'column'),
      });
      return parsed.success && isApplicationFrameFile(parsed.data.file)
        ? [parsed.data]
        : [];
    });
    if (safeFrames.length) fields.stackFrames = safeFrames;
  }
  return fields;
}

export function legacyBindings(value: unknown): LogMeta {
  const safe: LogMeta = {};
  for (const key of ['attempt', 'kind'] as const) {
    const candidate = readScalar(value, key);
    if (candidate === undefined) continue;
    const parsed = legacyFields[key].safeParse(candidate);
    if (parsed.success) safe[key] = parsed.data;
  }
  return safe;
}

export function redactLegacy(first: unknown, second: unknown): LogMeta {
  const errorFirst = isNativeError(first);
  const message = typeof first === 'string' ? first : second;
  const source = typeof first === 'string' || errorFirst ? second : first;
  const read = (key: string) => readLogField(source, key);
  const fields: LogMeta = {};

  for (const [key, validator] of Object.entries(legacyFields)) {
    const candidate = readScalar(source, key);
    if (candidate === undefined) continue;
    const parsed = validator.safeParse(candidate);
    if (parsed.success) fields[key] = parsed.data;
  }
  const code = safeCode(read('code'));
  const databaseErrorCode = getSafeDatabaseErrorCode(read('databaseErrorCode'));
  const upstreamCode = approvedString(read('upstreamCode'), upstreamCodes);
  if (code) fields.code = code;
  if (databaseErrorCode) fields.databaseErrorCode = databaseErrorCode;
  if (upstreamCode) fields.upstreamCode = upstreamCode;

  const error = errorFirst ? first : read('err');
  const event = approvedString(read('event'), legacyEvents);
  const messageEvent =
    typeof message === 'string' ? legacyMessages.get(message) : undefined;
  const name = event ?? messageEvent;
  const errorCode =
    safeCode(read('errorCode')) ?? safeCode(readLogField(error, 'code'));
  const detail = isNativeError(error)
    ? getSafeErrorDiagnostics(error, {
        operation: name ?? 'legacy_log',
        errorCode,
      })
    : source;
  return { ...fields, ...diagnostics(detail), event: name ?? 'legacy_log' };
}

export function redactEvent(event: TelemetryEvent): LogMeta | undefined {
  if ('operation' in event && !reviewedOperations.has(event.operation)) return;

  const safe = Object.fromEntries(
    Object.entries<unknown>(event).filter(
      ([key]) =>
        key !== 'level' && !Object.hasOwn(failureDiagnosticsSchema.shape, key),
    ),
  );
  if ('stage' in event) {
    const stages =
      event.event === 'billing_event_processed'
        ? billingStages
        : reviewedOperations;
    if (!approvedString(event.stage, stages)) delete safe.stage;
  }
  if (!approvedString(safe.lastCompletedStage, reviewedOperations))
    delete safe.lastCompletedStage;
  if (!approvedString(safe.model, reviewedModels)) delete safe.model;
  return { ...safe, ...diagnostics(event) };
}

export function withinLogByteLimit(record: LogMeta): boolean {
  return Buffer.byteLength(JSON.stringify(record), 'utf8') <= MAX_EVENT_BYTES;
}
