import { z } from 'zod';
import { getSafeDatabaseErrorCode } from '../dbErrors.js';

export const EVENT_SCHEMA_VERSION = 1;
export const MAX_EVENT_BYTES = 8_192;
export const MAX_STRING_LENGTH = 256;
export const MAX_ARRAY_LENGTH = 20;
export const MAX_NESTING_DEPTH = 4;

const identifier = z.guid();
const label = z
  .string()
  .max(MAX_STRING_LENGTH)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const operation = z
  .string()
  .max(96)
  .refine((name) => {
    const segments = name.split('.');
    return (
      segments.length > 1 &&
      segments.every((segment) => /^[a-z][a-z0-9_]*$/.test(segment))
    );
  });
const count = z.int().nonnegative();
const attempt = z.int().positive();
const durationMs = z.number().nonnegative();
const errorCode = z
  .string()
  .max(96)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const sqlState = z.string().regex(/^(?=.*[0-9])[0-9A-Z]{5}$/);

export const trustedContextSchema = z.strictObject({
  requestId: identifier.optional(),
  diagnosticId: identifier.optional(),
  trace_id: z
    .string()
    .regex(/^(?!0{32}$)[0-9a-f]{32}$/)
    .optional(),
  span_id: z
    .string()
    .regex(/^(?!0{16}$)[0-9a-f]{16}$/)
    .optional(),
  trace_flags: z.enum(['00', '01']).optional(),
  shopId: identifier.optional(),
  userId: identifier.optional(),
  uploadId: identifier.optional(),
  receiptId: identifier.optional(),
  recipeId: identifier.optional(),
  orderId: identifier.optional(),
  jobRunId: identifier.optional(),
  syncRunId: identifier.optional(),
  mutationId: identifier.optional(),
  billingEventId: z
    .union([identifier, z.string().regex(/^evt_[a-z0-9]{26}$/)])
    .optional(),
  checkoutId: identifier.optional(),
  runId: identifier.optional(),
});

const eventIdentitySchema = z.strictObject({
  service: z.enum(['neuton-api', 'neuton-worker', 'neuton-front']),
  environment: z.enum([
    'development',
    'test',
    'preview',
    'staging',
    'production',
  ]),
  version: label,
  entryPoint: z.enum([
    'http',
    'worker',
    'scheduler',
    'storage_cleanup',
    'billing',
    'release',
    'browser',
    'edge',
  ]),
  instanceId: label.optional(),
  processId: identifier.optional(),
});

function hasTraceContext(
  context: z.infer<typeof trustedContextSchema>,
): boolean {
  return (
    context.trace_id !== undefined ||
    (context.span_id === undefined && context.trace_flags === undefined)
  );
}

export const trustedEventContextSchema = eventIdentitySchema
  .extend(trustedContextSchema.shape)
  .refine(hasTraceContext);

export type TrustedContext = z.infer<typeof trustedContextSchema>;
export type TrustedEventContext = z.infer<typeof trustedEventContextSchema>;

const safeSymbol = z
  .string()
  .max(MAX_STRING_LENGTH)
  .refine((name) =>
    name
      .split('.')
      .every((segment) =>
        /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(segment),
      ),
  );
export const safeFrameSchema = z.strictObject({
  file: z
    .string()
    .max(MAX_STRING_LENGTH)
    .regex(/^src\/[A-Za-z0-9_./-]+\.[cm]?[jt]sx?$/)
    .refine((file) => !file.includes('//') && !file.includes('/.')),
  line: z.int().positive(),
  column: z.int().positive().optional(),
  functionName: safeSymbol.optional(),
});
const diagnosticCauseSchema = z.strictObject({
  errorCode: errorCode.optional(),
  errorType: safeSymbol,
  sqlState: sqlState.optional(),
});

export const failureDiagnosticsSchema = z.strictObject({
  ...diagnosticCauseSchema.shape,
  errorCategory: z
    .enum([
      'validation',
      'authentication',
      'authorization',
      'conflict',
      'rate_limit',
      'dependency',
      'database',
      'internal',
      'unknown',
    ])
    .optional(),
  retryable: z.boolean().optional(),
  fingerprint: label.optional(),
  causes: z.array(diagnosticCauseSchema).max(5).optional(),
  causesTruncated: z.boolean().optional(),
  causeTruncationReason: z
    .enum(['limit', 'cycle', 'unreadable', 'byte_limit'])
    .optional(),
  omittedCauseCount: count.optional(),
  rootCauseKnown: z.boolean().optional(),
  stackFrames: z.array(safeFrameSchema).max(MAX_ARRAY_LENGTH).optional(),
});

const reason = z.enum([
  'none',
  'unknown',
  'invalid_input',
  'invalid_document',
  'invalid_response',
  'invalid_signature',
  'missing_session',
  'expired_session',
  'changed_session',
  'origin_denied',
  'csrf_denied',
  'permission_denied',
  'resource_not_found',
  'route_not_found',
  'conflict',
  'throttled',
  'rate_limited',
  'timeout',
  'credentials_rejected',
  'credit_exhausted',
  'dependency_unavailable',
  'unexpected_error',
  'client_disconnected',
  'listener_lost',
  'access_revoked',
  'stream_closed',
  'cursor_expired',
  'cursor_out_of_range',
  'page_out_of_range',
  'access_scope_changed',
  'reset_required',
  'local_reconciliation_failed',
  'circuit_open',
  'threshold_reached',
  'probe_succeeded',
  'probe_failed',
  'queue_unavailable',
  'already_processed',
  'stale_attempt',
  'already_released',
  'zero_rows_affected',
  'quota_exhausted',
  'commit_unconfirmed',
  'transaction_failed',
  'failure_persistence_failed',
  'compensation_failed',
  'audit_write_failed',
  'post_commit_failed',
  'duplicate',
  'unsupported_event',
  'no_work',
  'shutdown_requested',
  'startup_failed',
]);

const baseEventSchema = z.strictObject({
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  timestamp: z.iso.datetime(),
  level: z.enum(['debug', 'info', 'warn', 'error', 'fatal']),
  ...eventIdentitySchema.shape,
  ...trustedContextSchema.shape,
});

export const httpRouteSchema = z.enum([
  'unmatched',
  'preflight',
  '/health',
  '/api/v1/analytics/dashboard',
  '/api/v1/analytics/inventory-value',
  '/api/v1/analytics/low-stock',
  '/api/v1/analytics/recent-orders',
  '/api/v1/auth/csrf',
  '/api/v1/auth/google/callback',
  '/api/v1/auth/google/complete',
  '/api/v1/auth/google/link',
  '/api/v1/auth/google/start',
  '/api/v1/auth/google/status',
  '/api/v1/auth/logout',
  '/api/v1/auth/logout-all',
  '/api/v1/auth/password/add',
  '/api/v1/auth/session/renew',
  '/api/v1/auth/sessions',
  '/api/v1/auth/sessions/:id',
  '/api/v1/auth/signin',
  '/api/v1/auth/signup',
  '/api/v1/billing/checkout',
  '/api/v1/billing/downgrade',
  '/api/v1/billing/portal',
  '/api/v1/billing/upgrade',
  '/api/v1/billing/upgrade/preview',
  '/api/v1/billing/usage',
  '/api/v1/billing/webhooks/paddle/:environment',
  '/api/v1/categories',
  '/api/v1/inventory',
  '/api/v1/inventory/adjust',
  '/api/v1/orders',
  '/api/v1/orders/:id',
  '/api/v1/orders/:id/cancel',
  '/api/v1/orders/:id/payments',
  '/api/v1/orders/:id/refund',
  '/api/v1/orders/:id/undo-delivery',
  '/api/v1/orders/:id/verify',
  '/api/v1/profile',
  '/api/v1/profile/password',
  '/api/v1/receipts',
  '/api/v1/receipts/:id',
  '/api/v1/receipts/:id/status',
  '/api/v1/receipts/:id/verify',
  '/api/v1/receipts/queue/pending-count',
  '/api/v1/recipes',
  '/api/v1/recipes/:id',
  '/api/v1/recipes/:id/archive',
  '/api/v1/recipes/:id/barcode-price',
  '/api/v1/recipes/:id/manual-product',
  '/api/v1/recipes/:id/photos/presign',
  '/api/v1/recipes/:id/photos/:photoId/stage',
  '/api/v1/recipes/:id/photos/:photoId/download-url',
  '/api/v1/recipes/:id/verify',
  '/api/v1/session',
  '/api/v1/shop',
  '/api/v1/shop-invitations',
  '/api/v1/shop-invitations/:invitationId/accept',
  '/api/v1/shop-invitations/:invitationId/decline',
  '/api/v1/shop-invitations/events',
  '/api/v1/shop-invitations/read',
  '/api/v1/shop/team/accounts/search',
  '/api/v1/shop/team/invitations',
  '/api/v1/shop/team/invitations/:invitationId',
  '/api/v1/shop/team/leave',
  '/api/v1/shop/team/members',
  '/api/v1/shop/team/members/:membershipId',
  '/api/v1/shops',
  '/api/v1/shops/:shopId',
  '/api/v1/sync/changes',
  '/api/v1/sync/events',
  '/api/v1/uploads/complete',
  '/api/v1/uploads/download-url',
  '/api/v1/uploads/presign',
]);

const completionFields = {
  operation,
  durationMs,
  stage: operation.optional(),
  reason: reason.optional(),
};
const optionalDiagnostics = failureDiagnosticsSchema.partial().shape;

export const httpMethodSchema = z.enum([
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
  'OTHER',
]);

const httpRequestCompleted = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('http_request_completed'),
  route: httpRouteSchema,
  method: httpMethodSchema,
  statusCode: z.int().min(100).max(599).optional(),
  outcome: z.enum([
    'success',
    'failure',
    'rejected',
    'aborted',
    'reset',
    'conflict',
    'degraded',
  ]),
  reason,
  databaseErrorCode: z
    .string()
    .refine((code) => getSafeDatabaseErrorCode(code) !== undefined)
    .optional(),
  sessionStoreDurationMs: durationMs.optional(),
  queued: z.boolean().optional(),
  dispatchOutcome: z
    .enum([
      'queued',
      'reused',
      'retried',
      'already_processed',
      'skipped',
      'unavailable',
    ])
    .optional(),
  pageCount: count.optional(),
  documentCount: count.optional(),
  hasMore: z.boolean().optional(),
  syncOutcome: z
    .enum(['changes', 'unchanged', 'reset', 'applied', 'conflict', 'rejected'])
    .optional(),
});

const outcome = z.enum([
  'success',
  'failure',
  'degraded',
  'skipped',
  'unknown',
]);
const documentKind = z.enum(['receipt', 'recipe']);
const quotaState = z.enum(['reserved', 'committed', 'released', 'unknown']);
const dependency = z.enum([
  'database',
  'document_extraction',
  'media_queue',
  'product_enrichment',
  'subscription_billing',
  'object_storage',
  'document_conversion',
]);
const provider = z.enum([
  'postgres',
  'postgresql',
  'render',
  'google',
  'openai',
  'upstash',
  'redis',
  'scrapy',
  'paddle',
  'cloudflare',
  'cloudflare_r2',
  'libheif',
  's3',
]);
const dependencyFields = { dependency, provider, operation };

const processStarted = baseEventSchema.extend({
  event: z.literal('process_started'),
  durationMs: durationMs.optional(),
});
const processShutdown = baseEventSchema.extend({
  ...optionalDiagnostics,
  event: z.literal('process_shutdown'),
  outcome,
  reason,
  durationMs,
  signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP']).optional(),
});
const processStartFailed = baseEventSchema.extend({
  ...optionalDiagnostics,
  event: z.literal('process_start_failed'),
  stage: operation.optional(),
  reason,
  durationMs: durationMs.optional(),
});
const authAccessDenied = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('auth_access_denied'),
  route: httpRouteSchema.optional(),
  outcome: z.literal('denied'),
  reason,
});
const securityEvent = baseEventSchema.extend({
  ...optionalDiagnostics,
  event: z.literal('security_event'),
  operation,
  stage: operation.optional(),
  outcome: z.enum(['denied', 'detected', 'prevented']),
  reason,
});
const syncCompleted = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('sync_completed'),
  outcome: z.enum([
    'success',
    'failure',
    'degraded',
    'reset',
    'conflict',
    'skipped',
    'unknown',
  ]),
  pageCount: count.optional(),
  documentCount: count.optional(),
  appliedCount: count.optional(),
  hasMore: z.boolean().optional(),
});
export const syncStreamRouteSchema = z.enum([
  '/api/v1/sync/events',
  '/api/v1/shop-invitations/events',
]);

const syncStreamEvent = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('sync_stream_event'),
  route: syncStreamRouteSchema.optional(),
  outcome: z.enum([
    'opened',
    'open_failed',
    'closed',
    'client_disconnected',
    'listener_lost',
    'access_revoked',
  ]),
  reason,
});
const dependencyCallCompleted = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  ...dependencyFields,
  event: z.literal('dependency_call_completed'),
  outcome: z.enum(['success', 'failure', 'degraded', 'rejected', 'unknown']),
  reason,
  attempt,
  retryable: z.boolean().optional(),
  fallback: z.boolean().optional(),
  technology: z
    .enum(['postgresql', 'redis', 'http', 'generative_ai', 's3', 'wasm'])
    .optional(),
  model: label.optional(),
  nativeCode: z
    .enum([
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
      'CONNECT_TIMEOUT',
      'CONNECTION_CLOSED',
      'CONNECTION_DESTROYED',
      'UNAUTHENTICATED',
      'PERMISSION_DENIED',
      'RESOURCE_EXHAUSTED',
      'DEADLINE_EXCEEDED',
      'UNAVAILABLE',
    ])
    .optional(),
  inputTokens: count.optional(),
  outputTokens: count.optional(),
});

const circuitState = z.enum(['closed', 'open', 'half_open']);
const circuitBreakerTransition = baseEventSchema
  .extend({
    ...dependencyFields,
    event: z.literal('circuit_breaker_transition'),
    fromState: circuitState,
    toState: circuitState,
    reason,
    durationMs: durationMs.optional(),
    attempt: attempt.optional(),
    retryable: z.boolean().optional(),
    fallback: z.boolean().optional(),
  })
  .refine(({ fromState, toState }) => fromState !== toState);

const dbTransactionSettled = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('db_transaction_settled'),
  outcome: z.enum(['committed', 'rolled_back', 'unknown']),
  failedStep: z
    .enum([
      'transaction.begin',
      'transaction.commit',
      'receipt.save',
      'recipe.save',
      'quota.settle',
      'upload.complete',
      'failure.record',
      'quota.release',
      'upload.clear_queue',
    ])
    .optional(),
  sqlState: sqlState.optional(),
  attempt: attempt.optional(),
});
const uploadDispatched = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('upload_dispatched'),
  kind: documentKind,
  outcome: z.enum([
    'queued',
    'reused',
    'retried',
    'already_processed',
    'skipped',
    'unavailable',
  ]),
  queued: z.boolean(),
});
const workerAttemptCompleted = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('worker_attempt_completed'),
  kind: documentKind.optional(),
  queue: z.literal('neuton-media'),
  outcome: z.enum([
    'completed',
    'retry_scheduled',
    'terminal_failure',
    'skipped',
    'stalled',
    'recovered',
    'unknown',
  ]),
  dependency: dependency.optional(),
  provider: provider.optional(),
  attempt,
  maxAttempts: attempt.optional(),
  queueWaitMs: durationMs.optional(),
  lastCompletedStage: operation.optional(),
  failurePersisted: z.boolean().optional(),
  quotaOutcome: quotaState.optional(),
});

export const iso4217MinorUnits = new Map(
  (
    [
      [
        0,
        'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF',
      ],
      [
        2,
        `AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD
      CAD CDF CHE CHF CHW CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL
      GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP
      LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK
      NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD
      SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU UZS VED VES WST
      XAD XCD XCG YER ZAR ZMW ZWG`,
      ],
      [3, 'BHD IQD JOD KWD LYD OMR TND'],
      [4, 'CLF UYW'],
    ] satisfies [number, string][]
  ).flatMap(([precision, codes]) =>
    codes.split(/\s+/).map((code): [string, number] => [code, precision]),
  ),
);

const documentProcessing = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('document_processing_completed'),
  outcome,
  lastCompletedStage: operation.optional(),
  documentState: z
    .enum(['completed', 'failed', 'processing', 'unknown'])
    .optional(),
  itemCount: count.optional(),
  matchedItemCount: count.optional(),
  unmatchedItemCount: count.optional(),
  fallback: z.boolean().optional(),
  failurePersisted: z.boolean().optional(),
  quotaOutcome: quotaState.optional(),
});
const receiptProcessing = documentProcessing
  .extend({
    kind: z.literal('receipt'),
    totalAmountMinor: z.int().optional(),
    currency: z
      .string()
      .refine((code) => iso4217MinorUnits.has(code))
      .optional(),
    currencyMinorUnits: z.int().min(0).max(4).optional(),
  })
  .refine(({ totalAmountMinor, currency, currencyMinorUnits }) => {
    if (totalAmountMinor === undefined) {
      return currency === undefined && currencyMinorUnits === undefined;
    }
    return (
      currency !== undefined &&
      (currencyMinorUnits === undefined ||
        currencyMinorUnits === iso4217MinorUnits.get(currency))
    );
  });
const documentProcessingCompleted = z.discriminatedUnion('kind', [
  receiptProcessing,
  documentProcessing.extend({ kind: z.literal('recipe') }),
]);

const quotaOutcomeRecorded = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('quota_outcome_recorded'),
  outcome: z.enum([
    ...quotaState.options,
    'failed',
    'already_released',
    'stale_attempt',
    'zero_rows_affected',
    'recovered',
  ]),
  affectedRowCount: count.optional(),
});
const billingEventProcessed = baseEventSchema.extend({
  ...completionFields,
  ...optionalDiagnostics,
  event: z.literal('billing_event_processed'),
  billingMode: z.enum(['sandbox', 'live']),
  stage: z.enum([
    'ingress',
    'claim',
    'application',
    'reconciliation',
    'recovery',
  ]),
  outcome: z.enum([
    'accepted',
    'claimed',
    'applied',
    'duplicate',
    'retry_scheduled',
    'reconciled',
    'recovered',
    'skipped',
    'failed',
    'unknown',
  ]),
});

const scheduleFields = {
  ...completionFields,
  ...optionalDiagnostics,
  outcome,
  processedCount: count.optional(),
  failedCount: count.optional(),
  oldestUnresolvedAgeMs: durationMs.optional(),
};
const scheduledRunCompleted = baseEventSchema.extend({
  ...scheduleFields,
  event: z.literal('scheduled_run_completed'),
});
const storageCleanupCompleted = baseEventSchema.extend({
  ...scheduleFields,
  event: z.literal('storage_cleanup_completed'),
  deletedCount: count.optional(),
  expiredCount: count.optional(),
});
const independentFailureRecorded = baseEventSchema.extend({
  ...optionalDiagnostics,
  event: z.literal('independent_failure_recorded'),
  operation,
  outcome: z.literal('failure'),
  failureKind: z.enum([
    'post_commit',
    'audit',
    'compensation',
    'failure_persistence',
  ]),
  stage: operation.optional(),
  reason,
  durationMs: durationMs.optional(),
});
const deploymentSucceeded = baseEventSchema.extend({
  event: z.literal('deployment_succeeded'),
  entryPoint: z.literal('release'),
  deploymentId: label,
  action: z.enum(['deploy', 'rollback']),
  platform: z.enum(['render', 'cloudflare_pages']),
});

export const eventSchema = z
  .discriminatedUnion('event', [
    processStarted,
    processShutdown,
    processStartFailed,
    httpRequestCompleted,
    authAccessDenied,
    securityEvent,
    syncCompleted,
    syncStreamEvent,
    dependencyCallCompleted,
    circuitBreakerTransition,
    dbTransactionSettled,
    uploadDispatched,
    workerAttemptCompleted,
    documentProcessingCompleted,
    quotaOutcomeRecorded,
    billingEventProcessed,
    scheduledRunCompleted,
    storageCleanupCompleted,
    independentFailureRecorded,
    deploymentSucceeded,
  ])
  .refine(hasTraceContext);

export type TelemetryEvent = z.infer<typeof eventSchema>;
type WithoutTrustedFields<Event> = Event extends TelemetryEvent
  ? Omit<Event, keyof TrustedEventContext | 'schemaVersion'>
  : never;
export type TelemetryEventInput = WithoutTrustedFields<TelemetryEvent>;
export type FailureDiagnostics = z.infer<typeof failureDiagnosticsSchema>;
export type IndependentFailureEvent = Extract<
  TelemetryEvent,
  { event: 'independent_failure_recorded' }
>;
export type IndependentFailureInput = Omit<
  WithoutTrustedFields<IndependentFailureEvent>,
  'event' | 'level' | 'outcome'
>;
