import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import {
  MAX_ARRAY_LENGTH,
  MAX_EVENT_BYTES,
  MAX_NESTING_DEPTH,
  MAX_STRING_LENGTH,
  type TelemetryEventInput,
  type TrustedEventContext,
} from '../src/lib/logger/events.js';
import {
  createIndependentFailureEvent,
  type EventRejectionReason,
  mergeTrustedContext,
  validateEvent,
} from '../src/lib/logger/validate.js';

const context = {
  service: 'neuton-api',
  environment: 'test',
  entryPoint: 'http',
  version: 'test-revision',
  requestId: '0410c8ac-0249-4dd1-9253-f079ad82f15c',
  userId: '6858ed28-d187-400a-b178-20e458cbff3a',
  shopId: '4f20a1e0-d2b5-4506-8246-383f4271abc1',
  trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
  span_id: '00f067aa0ba902b7',
  trace_flags: '01',
} satisfies TrustedEventContext;

const http = {
  timestamp: '2026-12-29T12:02:10.000Z',
  level: 'info',
  event: 'http_request_completed',
  operation: 'receipt.get',
  route: '/api/v1/receipts/:id',
  method: 'GET',
  statusCode: 200,
  outcome: 'success',
  reason: 'none',
  durationMs: 1.25,
} satisfies TelemetryEventInput;

const completion = {
  timestamp: http.timestamp,
  level: 'info',
  durationMs: 12.5,
} satisfies Partial<TelemetryEventInput>;

const receipt = {
  ...completion,
  event: 'document_processing_completed',
  kind: 'receipt',
  operation: 'receipt.process',
  outcome: 'success',
  itemCount: 11,
  totalAmountMinor: 184000,
  currency: 'ILS',
  currencyMinorUnits: 2,
} satisfies TelemetryEventInput;

const deployment = {
  timestamp: http.timestamp,
  level: 'info',
  event: 'deployment_succeeded',
  deploymentId: 'dep-123',
  action: 'rollback',
  platform: 'render',
} satisfies TelemetryEventInput;

function assertRejected(
  payload: unknown,
  rejectionReason: EventRejectionReason,
): void {
  assert.deepEqual(validateEvent(payload, context), {
    ok: false,
    rejectionReason,
  });
}

test('HTTP completion keeps trusted identity and omits unbound caller identity', () => {
  const result = validateEvent(
    {
      ...http,
      schemaVersion: 2,
      service: 'neuton-front',
      environment: 'production',
      entryPoint: 'edge',
      version: 'forged',
      requestId: '10829a2f-87d2-49b0-9e86-e5028afe65c5',
      userId: '10829a2f-87d2-49b0-9e86-e5028afe65c5',
      shopId: '10829a2f-87d2-49b0-9e86-e5028afe65c5',
      trace_id: 'a'.repeat(32),
      span_id: 'b'.repeat(16),
      uploadId: '10829a2f-87d2-49b0-9e86-e5028afe65c5',
    },
    context,
  );
  assert.deepEqual(result, {
    ok: true,
    event: { ...http, ...context, schemaVersion: 1 },
  });
});

test('HTTP completion rejects an unrecognized route and invalid trusted trace context', () => {
  assert.deepEqual(
    validateEvent({ ...http, route: '/api/v1/receipts/raw-id' }, context),
    {
      ok: false,
      rejectionReason: 'invalid_event',
    },
  );
  assert.deepEqual(
    validateEvent(http, { ...context, trace_id: '0'.repeat(32) }),
    {
      ok: false,
      rejectionReason: 'invalid_context',
    },
  );
});

test('validates dependency, transaction, document, quota and scheduled completions', () => {
  const payloads = [
    {
      ...completion,
      event: 'dependency_call_completed',
      operation: 'receipt.extract',
      dependency: 'document_extraction',
      provider: 'google',
      outcome: 'degraded',
      reason: 'invalid_response',
      attempt: 2,
      retryable: false,
      fallback: true,
      inputTokens: 120,
      outputTokens: 48,
    },
    {
      ...completion,
      event: 'db_transaction_settled',
      operation: 'receipt.commit',
      outcome: 'rolled_back',
      reason: 'transaction_failed',
      failedStep: 'quota.settle',
      sqlState: '40001',
      attempt: 1,
      retryable: true,
    },
    {
      ...completion,
      event: 'db_transaction_settled',
      operation: 'receipt.commit',
      outcome: 'unknown',
      reason: 'commit_unconfirmed',
      attempt: 1,
    },
    receipt,
    {
      ...completion,
      event: 'quota_outcome_recorded',
      operation: 'quota.release',
      outcome: 'zero_rows_affected',
      reason: 'zero_rows_affected',
      affectedRowCount: 0,
    },
    {
      ...completion,
      event: 'scheduled_run_completed',
      operation: 'quota.sweep',
      outcome: 'success',
      processedCount: 4,
      failedCount: 0,
    },
  ] satisfies TelemetryEventInput[];
  for (const payload of payloads) {
    assert.deepEqual(validateEvent(payload, context), {
      ok: true,
      event: { ...payload, ...context, schemaVersion: 1 },
    });
  }
});

test('validates the remaining process, security, sync and workflow variants', () => {
  const payloads = [
    { ...completion, event: 'process_started' },
    {
      ...completion,
      event: 'process_shutdown',
      outcome: 'success',
      reason: 'shutdown_requested',
    },
    { ...completion, event: 'process_start_failed', reason: 'startup_failed' },
    {
      ...completion,
      event: 'auth_access_denied',
      operation: 'auth.access',
      outcome: 'denied',
      reason: 'expired_session',
    },
    {
      timestamp: http.timestamp,
      level: 'warn',
      event: 'security_event',
      operation: 'identity.check_origin',
      outcome: 'prevented',
      reason: 'origin_denied',
    },
    {
      ...completion,
      event: 'sync_completed',
      operation: 'sync.changes',
      outcome: 'reset',
      reason: 'cursor_expired',
      pageCount: 1,
    },
    {
      ...completion,
      event: 'sync_stream_event',
      operation: 'sync.stream',
      outcome: 'listener_lost',
      reason: 'listener_lost',
    },
    {
      timestamp: http.timestamp,
      level: 'warn',
      event: 'circuit_breaker_transition',
      operation: 'receipt.extract',
      dependency: 'document_extraction',
      provider: 'google',
      fromState: 'closed',
      toState: 'open',
      reason: 'threshold_reached',
    },
    {
      ...completion,
      event: 'upload_dispatched',
      operation: 'upload.dispatch',
      kind: 'receipt',
      outcome: 'reused',
      queued: true,
    },
    {
      ...completion,
      event: 'worker_attempt_completed',
      operation: 'receipt.process',
      kind: 'receipt',
      queue: 'neuton-media',
      outcome: 'terminal_failure',
      attempt: 1,
      maxAttempts: 2,
      failurePersisted: true,
      queueWaitMs: 120,
    },
    {
      ...completion,
      event: 'billing_event_processed',
      operation: 'billing.webhook',
      outcome: 'duplicate',
      billingMode: 'sandbox',
      stage: 'claim',
    },
    {
      ...completion,
      event: 'storage_cleanup_completed',
      operation: 'storage.cleanup',
      outcome: 'degraded',
      deletedCount: 4,
      failedCount: 1,
    },
  ] satisfies TelemetryEventInput[];
  for (const payload of payloads) {
    assert.deepEqual(validateEvent(payload, context), {
      ok: true,
      event: { ...payload, ...context, schemaVersion: 1 },
    });
  }
});

test('release events use release context and preserve their verified timestamp', () => {
  const release = {
    service: 'neuton-front',
    environment: 'preview',
    version: '2030306',
    entryPoint: 'release',
  } satisfies TrustedEventContext;
  assert.deepEqual(validateEvent(deployment, release), {
    ok: true,
    event: { ...deployment, ...release, schemaVersion: 1 },
  });
  assertRejected({ ...deployment, entryPoint: 'release' }, 'invalid_event');
});

test('independent failures have their own event and keep safe diagnostics', () => {
  const payload = {
    timestamp: http.timestamp,
    operation: 'quota.release',
    failureKind: 'compensation',
    reason: 'compensation_failed',
    errorCode: 'QUOTA_RELEASE_FAILED',
    errorType: 'AppError',
    errorCategory: 'database',
    retryable: true,
    stackFrames: [
      { file: 'src/lib/quota.ts', line: 64, functionName: 'Quota.release' },
    ],
  } satisfies Parameters<typeof createIndependentFailureEvent>[0];
  assert.deepEqual(createIndependentFailureEvent(payload, context), {
    ok: true,
    event: {
      ...payload,
      ...context,
      event: 'independent_failure_recorded',
      level: 'error',
      outcome: 'failure',
      schemaVersion: 1,
    },
  });
  const unsafe = { ...payload, error: new Error('sensitive synthetic canary') };
  assert.deepEqual(createIndependentFailureEvent(unsafe, context), {
    ok: false,
    rejectionReason: 'unsafe_input',
  });
});

test('context enrichment adds approved IDs and refuses conflicting bindings', () => {
  const uploadId = '10829a2f-87d2-49b0-9e86-e5028afe65c5';
  assert.deepEqual(
    mergeTrustedContext(context, { uploadId, userId: context.userId }),
    {
      ok: true,
      context: { ...context, uploadId },
    },
  );
  assert.deepEqual(mergeTrustedContext(context, { userId: uploadId }), {
    ok: false,
    rejectionReason: 'invalid_context',
  });
  const unsafe = { uploadId, sessionId: 'session-canary' };
  assert.deepEqual(mergeTrustedContext(context, unsafe), {
    ok: false,
    rejectionReason: 'invalid_context',
  });
});

test('the envelope excludes unrecognized fields and forbidden names at every level', () => {
  for (const key of [
    'extra',
    'sessionId',
    'session_id',
    'sessionKey',
    'jobId',
    'mediaJobId',
    'password',
    'sql',
    'signedUrl',
    'email',
    'cookie',
    'csrf',
    'otp',
    'prompt',
    'rawPayload',
    'checkoutToken',
    'leaseToken',
  ]) {
    assertRejected(
      { ...http, [key]: 'sensitive synthetic canary' },
      'invalid_event',
    );
  }
  assertRejected(
    {
      ...http,
      causes: [{ errorType: 'Error', sql: 'sensitive synthetic canary' }],
    },
    'invalid_event',
  );
  assertRejected(
    {
      ...http,
      stackFrames: [{ file: 'src/../private.ts', line: 10 }],
    },
    'invalid_event',
  );
});

test('the contract rejects invalid envelope, outcomes and context values', () => {
  assertRejected({ ...http, event: 'raw_payload' }, 'invalid_event');
  assertRejected({ ...http, outcome: 'committed' }, 'invalid_event');
  assertRejected({ ...http, reason: 'anything_goes' }, 'invalid_event');
  assertRejected(
    { ...http, timestamp: '2026-12-29T13:02:10+01:00' },
    'invalid_event',
  );
  assertRejected({ ...http, durationMs: Number.NaN }, 'invalid_event');
  assertRejected({ ...http, statusCode: 700 }, 'invalid_event');
  const invalidFlags = { ...context };
  Reflect.set(invalidFlags, 'trace_flags', 'ff');
  const invalidContexts = [
    { ...context, span_id: '0'.repeat(16) },
    { ...context, trace_id: 'g'.repeat(32) },
    { ...context, trace_id: undefined },
    invalidFlags,
    { ...context, requestId: 'not-a-uuid' },
  ];
  for (const invalid of invalidContexts) {
    assert.deepEqual(validateEvent(http, invalid), {
      ok: false,
      rejectionReason: 'invalid_context',
    });
  }
});

test('receipt totals require ISO currency and safe integer minor units', () => {
  for (const data of [
    { currency: 'JPY', currencyMinorUnits: 0 },
    { currency: 'KWD', currencyMinorUnits: 3 },
    { currency: 'AFN', currencyMinorUnits: 2 },
    { currency: 'CLF', currencyMinorUnits: 4 },
    { currency: 'ILS', currencyMinorUnits: undefined },
  ]) {
    assert.equal(validateEvent({ ...receipt, ...data }, context).ok, true);
  }
  for (const data of [
    { currency: 'ZZZ' },
    { currency: 'ils' },
    { currency: 'ILS', currencyMinorUnits: 3 },
    { currency: 'JPY', currencyMinorUnits: 2 },
    { currency: 'AFN', currencyMinorUnits: 0 },
    { currency: undefined },
    { totalAmountMinor: undefined },
    { totalAmountMinor: 1840.5 },
    { totalAmountMinor: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'recipe' },
  ]) {
    assertRejected({ ...receipt, ...data }, 'invalid_event');
  }
  assertRejected(
    {
      ...http,
      totalAmountMinor: receipt.totalAmountMinor,
      currency: receipt.currency,
    },
    'invalid_event',
  );
});

test('the encoded byte cap counts multibyte symbols and accepts small diagnostics', () => {
  const smallFrame = {
    file: 'src/lib/example.ts',
    line: 1,
    functionName: 'Example.run',
  };
  const small = { ...http, stackFrames: [smallFrame] };
  assert.equal(validateEvent(small, context).ok, true);
  const unicodeFrame = {
    ...smallFrame,
    functionName: 'א'.repeat(MAX_STRING_LENGTH),
  };
  const stackFrames = Array.from(
    { length: MAX_ARRAY_LENGTH },
    () => unicodeFrame,
  );
  const oversized = { ...http, stackFrames };
  const encoded = JSON.stringify({
    ...oversized,
    ...context,
    schemaVersion: 1,
  });
  assert.ok(encoded.length < MAX_EVENT_BYTES);
  assert.ok(Buffer.byteLength(encoded, 'utf8') > MAX_EVENT_BYTES);
  assertRejected(oversized, 'event_size_limit');
});

test('string, array and nesting limits reject data before schema parsing', () => {
  assertRejected(
    { ...http, operation: 'a'.repeat(MAX_STRING_LENGTH + 1) },
    'string_limit',
  );
  assertRejected(
    {
      ...http,
      stackFrames: Array.from({ length: MAX_ARRAY_LENGTH + 1 }, () => ({
        file: 'src/lib/example.ts',
        line: 1,
      })),
    },
    'array_limit',
  );
  let nested = {};
  for (let depth = 0; depth < MAX_NESTING_DEPTH; depth += 1)
    nested = { child: nested };
  assertRejected({ ...http, nested }, 'nesting_limit');
});

test('circular input, accessors and proxies fail safely without running user code', () => {
  let accessed = false;
  const hostile = {
    ...http,
    get operation() {
      accessed = true;
      throw new Error('sensitive synthetic canary');
    },
  };
  assertRejected(hostile, 'unsafe_input');
  assert.equal(accessed, false);
  const circular: { self?: object } = {};
  circular.self = circular;
  assertRejected({ ...http, circular }, 'unsafe_input');
  const proxy = new Proxy(http, {
    ownKeys() {
      accessed = true;
      throw new Error('sensitive synthetic canary');
    },
  });
  assertRejected(proxy, 'unsafe_input');
  assert.equal(accessed, false);
  const maliciousContext = {
    ...context,
    get shopId(): string {
      accessed = true;
      throw new Error('sensitive synthetic canary');
    },
  };
  assert.deepEqual(validateEvent(http, maliciousContext), {
    ok: false,
    rejectionReason: 'unsafe_input',
  });
  assert.equal(accessed, false);
});
