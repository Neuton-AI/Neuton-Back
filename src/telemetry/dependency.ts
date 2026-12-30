import {
  type Attributes,
  context,
  type Meter,
  metrics,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import { z } from 'zod';
import {
  ExtractionTimeoutError,
  httpStatus,
  isPermanentError,
  isUnknownModelError,
} from '../lib/jobErrors.js';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../lib/logger/events.js';
import { apiLogger, workerLogger } from '../lib/logger/index.js';
import type { LogContext, Logger } from '../lib/logger/types.js';
import { resolveTelemetryIdentity } from './resources.js';

type DependencyCallEvent = Extract<
  TelemetryEventInput,
  { event: 'dependency_call_completed' }
>;
export type CircuitTransitionEvent = Extract<
  TelemetryEventInput,
  { event: 'circuit_breaker_transition' }
>;

export type DependencyCapability = DependencyCallEvent['dependency'];
export type DependencyProvider = DependencyCallEvent['provider'];
export type DependencyOutcome = DependencyCallEvent['outcome'];
export type DependencyReason = DependencyCallEvent['reason'];
type DependencyTechnology = NonNullable<DependencyCallEvent['technology']>;
type DependencyNativeCode = NonNullable<DependencyCallEvent['nativeCode']>;

const uuidSchema = z.uuid();
const labelSchema = z
  .string()
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const billingEventIdSchema = z.union([
  uuidSchema,
  z.string().regex(/^evt_[a-z0-9]{26}$/),
]);

const allowedNativeCodes: ReadonlySet<DependencyNativeCode> = new Set([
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
]);

function toNativeCode(value: unknown): DependencyNativeCode | undefined {
  if (typeof value !== 'string') return undefined;
  for (const allowed of allowedNativeCodes) {
    if (allowed === value) return allowed;
  }
  return undefined;
}

function toRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    record[key] = entry;
  }
  return record;
}

export interface DependencyMetrics {
  record(input: {
    dependency: DependencyCapability;
    provider: DependencyProvider;
    operation: string;
    outcome: DependencyOutcome;
    reason: DependencyReason;
    durationMs: number;
  }): void;
}

function createDependencyMetrics(
  meter: Meter = metrics.getMeter('neuton.dependency'),
): DependencyMetrics {
  const operations = meter.createCounter('neuton.dependency.operations', {
    unit: '{operation}',
  });
  const duration = meter.createHistogram('neuton.dependency.duration', {
    unit: 's',
  });

  return {
    record(input) {
      const attributes: Attributes = {
        'neuton.dependency': input.dependency,
        'neuton.provider': input.provider,
        'neuton.operation': input.operation,
        'neuton.outcome': input.outcome,
        'neuton.reason': input.reason,
      };
      operations.add(1, attributes);
      duration.record(Math.max(0, input.durationMs) / 1_000, attributes);
    },
  };
}

let defaultMetrics: DependencyMetrics | undefined;

function getDefaultDependencyMetrics(): DependencyMetrics {
  defaultMetrics ??= createDependencyMetrics();
  return defaultMetrics;
}

export function resetDependencyMetricsForTest(
  custom?: DependencyMetrics,
): void {
  defaultMetrics = custom;
}

export function activeServiceLogger(): Logger {
  return resolveTelemetryIdentity().serviceName === 'neuton-worker'
    ? workerLogger
    : apiLogger;
}

function safeTrustedContext(
  source?: TrustedContext | LogContext,
): TrustedContext {
  const entries = toRecord(source);
  if (!entries) return {};
  const result: TrustedContext = {};
  const readUuid = (key: string): string | undefined => {
    const parsed = uuidSchema.safeParse(entries[key]);
    return parsed.success ? parsed.data : undefined;
  };
  const requestId = readUuid('requestId');
  const diagnosticId = readUuid('diagnosticId');
  const shopId = readUuid('shopId');
  const userId = readUuid('userId');
  const uploadId = readUuid('uploadId');
  const receiptId = readUuid('receiptId');
  const recipeId = readUuid('recipeId');
  const orderId = readUuid('orderId');
  const jobRunId = readUuid('jobRunId');
  const syncRunId = readUuid('syncRunId');
  const mutationId = readUuid('mutationId');
  const checkoutId = readUuid('checkoutId');
  const runId = readUuid('runId');
  const billingEvent = billingEventIdSchema.safeParse(entries.billingEventId);

  if (requestId) result.requestId = requestId;
  if (diagnosticId) result.diagnosticId = diagnosticId;
  if (shopId) result.shopId = shopId;
  if (userId) result.userId = userId;
  if (uploadId) result.uploadId = uploadId;
  if (receiptId) result.receiptId = receiptId;
  if (recipeId) result.recipeId = recipeId;
  if (orderId) result.orderId = orderId;
  if (jobRunId) result.jobRunId = jobRunId;
  if (syncRunId) result.syncRunId = syncRunId;
  if (mutationId) result.mutationId = mutationId;
  if (billingEvent.success) result.billingEventId = billingEvent.data;
  if (checkoutId) result.checkoutId = checkoutId;
  if (runId) result.runId = runId;
  return result;
}

function readMeasuredCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function extractMeasuredTokens(
  provider: 'google' | 'openai',
  payload: unknown,
): { inputTokens?: number; outputTokens?: number } {
  const record = toRecord(payload);
  if (!record) return {};
  if (provider === 'google') {
    const usage = toRecord(record.usageMetadata) ?? record;
    const inputTokens = readMeasuredCount(usage.promptTokenCount);
    const outputTokens = readMeasuredCount(usage.candidatesTokenCount);
    return {
      ...(inputTokens !== undefined && { inputTokens }),
      ...(outputTokens !== undefined && { outputTokens }),
    };
  }
  const usage = toRecord(record.usage) ?? record;
  const inputTokens =
    readMeasuredCount(usage.input_tokens) ??
    readMeasuredCount(usage.prompt_tokens);
  const outputTokens =
    readMeasuredCount(usage.output_tokens) ??
    readMeasuredCount(usage.completion_tokens);
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
  };
}

function readErrorProperty(error: unknown, key: string): unknown {
  const entries = toRecord(error);
  if (!entries) return undefined;
  if (key in entries) return entries[key];
  if (key === 'name' && error instanceof Error) return error.name;
  if (key === 'message' && error instanceof Error) return error.message;
  if (key === 'cause' && error instanceof Error) return error.cause;
  return undefined;
}

function readNativeCode(error: unknown): DependencyNativeCode | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined; depth++) {
    const code = toNativeCode(readErrorProperty(current, 'code'));
    if (code) return code;
    const statusText = toNativeCode(readErrorProperty(current, 'statusText'));
    if (statusText) return statusText;
    current = readErrorProperty(current, 'cause');
  }
  return undefined;
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = readErrorProperty(error, 'message');
  return typeof message === 'string' ? message : '';
}

interface ClassifiedDependencyFailure {
  outcome: Exclude<DependencyOutcome, 'success'>;
  reason: DependencyReason;
  retryable: boolean;
  nativeCode?: DependencyNativeCode;
}

function classifyDependencyFailure(
  error: unknown,
): ClassifiedDependencyFailure {
  const nativeCode = readNativeCode(error);
  const name = readErrorProperty(error, 'name');
  const message = readErrorMessage(error);
  const status = httpStatus(error);

  if (name === 'CircuitOpenError') {
    return {
      outcome: 'rejected',
      reason: 'circuit_open',
      retryable: true,
    };
  }
  if (
    error instanceof ExtractionTimeoutError ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    nativeCode === 'ETIMEDOUT' ||
    nativeCode === 'CONNECT_TIMEOUT' ||
    nativeCode === 'DEADLINE_EXCEEDED' ||
    status === 408 ||
    status === 504 ||
    /timed?\s*out|deadline exceeded/i.test(message)
  ) {
    return {
      outcome: 'failure',
      reason: 'timeout',
      retryable: true,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (
    status === 402 ||
    /insufficient_quota|credit|billing.*exhausted|no prepaid credit/i.test(
      message,
    )
  ) {
    return {
      outcome: 'rejected',
      reason: 'credit_exhausted',
      retryable: false,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    nativeCode === 'UNAUTHENTICATED' ||
    nativeCode === 'PERMISSION_DENIED'
  ) {
    return {
      outcome: 'rejected',
      reason: 'credentials_rejected',
      retryable: false,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (status === 429 || nativeCode === 'RESOURCE_EXHAUSTED') {
    return {
      outcome: 'rejected',
      reason: 'rate_limited',
      retryable: true,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (name === 'UnusableResponseError' || error instanceof SyntaxError) {
    return {
      outcome: 'failure',
      reason: 'invalid_response',
      retryable: true,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (isUnknownModelError(error)) {
    return {
      outcome: 'failure',
      reason: 'dependency_unavailable',
      retryable: true,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (isPermanentError(error)) {
    return {
      outcome: 'rejected',
      reason: 'invalid_input',
      retryable: false,
      ...(nativeCode && { nativeCode }),
    };
  }
  if (
    (status !== null && status >= 500) ||
    nativeCode === 'ECONNREFUSED' ||
    nativeCode === 'ECONNRESET' ||
    nativeCode === 'ENOTFOUND' ||
    nativeCode === 'CONNECTION_CLOSED' ||
    nativeCode === 'CONNECTION_DESTROYED' ||
    nativeCode === 'UNAVAILABLE'
  ) {
    return {
      outcome: 'failure',
      reason: 'dependency_unavailable',
      retryable: true,
      ...(nativeCode && { nativeCode }),
    };
  }
  return {
    outcome: 'failure',
    reason: 'unknown',
    retryable: false,
  };
}

export interface DependencyObservationOptions {
  dependency: DependencyCapability;
  provider: DependencyProvider;
  operation: string;
  attempt: number;
  technology?: DependencyTechnology;
  spanKind?: SpanKind.CLIENT | SpanKind.PRODUCER;
  model?: string;
  fallback?: boolean;
  context?: TrustedContext | LogContext;
  logger?: Logger;
  metrics?: DependencyMetrics;
}

export interface DependencyResultMetadata {
  outcome?: DependencyOutcome;
  reason?: DependencyReason;
  retryable?: boolean;
  fallback?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  nativeCode?: DependencyNativeCode;
}

function safeModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const parsed = labelSchema.safeParse(model);
  return parsed.success ? parsed.data : undefined;
}

function eventLevelForOutcome(
  outcome: DependencyOutcome,
  reason: DependencyReason,
  retryable: boolean | undefined,
  fallback: boolean | undefined,
): DependencyCallEvent['level'] {
  if (outcome === 'success') return fallback ? 'warn' : 'info';
  if (
    reason === 'credentials_rejected' ||
    reason === 'credit_exhausted' ||
    (outcome === 'failure' && retryable === false)
  ) {
    return 'error';
  }
  return 'warn';
}

function startDependencySpan(
  options: DependencyObservationOptions,
  model: string | undefined,
) {
  const parent = context.active();
  const parentSpanContext = trace.getSpanContext(parent);
  if (
    !parentSpanContext ||
    !trace.isSpanContextValid(parentSpanContext) ||
    (parentSpanContext.traceFlags & TraceFlags.SAMPLED) === 0
  ) {
    return { span: undefined, scoped: parent };
  }
  const span = trace.getTracer('neuton.dependency').startSpan(
    options.operation,
    {
      kind: options.spanKind ?? SpanKind.CLIENT,
      attributes: {
        'neuton.dependency': options.dependency,
        'neuton.provider': options.provider,
        'neuton.operation': options.operation,
        'neuton.attempt': options.attempt,
        ...(options.technology && {
          'neuton.technology': options.technology,
        }),
        ...(model && { 'neuton.model': model }),
      },
    },
    parent,
  );
  return { span, scoped: trace.setSpan(parent, span) };
}

export async function observeDependencyCall<T>(
  options: DependencyObservationOptions,
  execute: (
    setMetadata: (meta: DependencyResultMetadata) => void,
  ) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const model = safeModel(options.model);
  const trusted = safeTrustedContext(options.context);
  const logger = options.logger ?? activeServiceLogger();
  const recorder = options.metrics ?? getDefaultDependencyMetrics();
  const metadata: DependencyResultMetadata = {
    fallback: options.fallback,
  };
  const { span, scoped } = startDependencySpan(options, model);

  let outcome: DependencyOutcome = 'success';
  let reason: DependencyReason = 'none';
  let retryable: boolean | undefined;
  let nativeCode: DependencyNativeCode | undefined;

  try {
    const result = await context.with(scoped, () =>
      execute((update) => {
        Object.assign(metadata, update);
      }),
    );
    outcome = metadata.outcome ?? 'success';
    reason = metadata.reason ?? 'none';
    retryable = metadata.retryable;
    nativeCode = metadata.nativeCode;
    return result;
  } catch (error) {
    const classified = classifyDependencyFailure(error);
    outcome = metadata.outcome ?? classified.outcome;
    reason = metadata.reason ?? classified.reason;
    retryable = metadata.retryable ?? classified.retryable;
    nativeCode = metadata.nativeCode ?? classified.nativeCode;
    throw error;
  } finally {
    const durationMs = Math.max(0, performance.now() - started);
    const fallback = metadata.fallback ?? options.fallback;
    const inputTokens = readMeasuredCount(metadata.inputTokens);
    const outputTokens = readMeasuredCount(metadata.outputTokens);
    try {
      recorder.record({
        dependency: options.dependency,
        provider: options.provider,
        operation: options.operation,
        outcome,
        reason,
        durationMs,
      });
      const event: DependencyCallEvent = {
        event: 'dependency_call_completed',
        level: eventLevelForOutcome(outcome, reason, retryable, fallback),
        timestamp: new Date().toISOString(),
        dependency: options.dependency,
        provider: options.provider,
        operation: options.operation,
        outcome,
        reason,
        attempt: options.attempt,
        durationMs,
        ...(retryable !== undefined && { retryable }),
        ...(fallback !== undefined && { fallback }),
        ...(options.technology && { technology: options.technology }),
        ...(model && { model }),
        ...(nativeCode && { nativeCode }),
        ...(inputTokens !== undefined && { inputTokens }),
        ...(outputTokens !== undefined && { outputTokens }),
      };
      context.with(scoped, () => {
        logger.event(event, trusted);
      });
      if (span) {
        span.setAttributes({
          'neuton.outcome': outcome,
          'neuton.reason': reason,
          ...(retryable !== undefined && { 'neuton.retryable': retryable }),
          ...(fallback !== undefined && { 'neuton.fallback': fallback }),
          ...(nativeCode && { 'neuton.native_code': nativeCode }),
          ...(inputTokens !== undefined && {
            'gen_ai.usage.input_tokens': inputTokens,
          }),
          ...(outputTokens !== undefined && {
            'gen_ai.usage.output_tokens': outputTokens,
          }),
        });
        span.setStatus({
          code:
            outcome === 'success' || outcome === 'degraded'
              ? SpanStatusCode.OK
              : SpanStatusCode.ERROR,
        });
      }
    } catch {
      void 0;
    } finally {
      try {
        span?.end();
      } catch {
        void 0;
      }
    }
  }
}

export function recordCircuitTransition(input: {
  dependency: DependencyCapability;
  provider: DependencyProvider;
  operation: string;
  fromState: CircuitTransitionEvent['fromState'];
  toState: CircuitTransitionEvent['toState'];
  reason: DependencyReason;
  durationMs?: number;
  attempt?: number;
  retryable?: boolean;
  fallback?: boolean;
  context?: TrustedContext | LogContext;
  logger?: Logger;
}): void {
  if (input.fromState === input.toState) return;
  try {
    const logger = input.logger ?? activeServiceLogger();
    logger.event(
      {
        event: 'circuit_breaker_transition',
        level: input.toState === 'closed' ? 'info' : 'warn',
        timestamp: new Date().toISOString(),
        dependency: input.dependency,
        provider: input.provider,
        operation: input.operation,
        fromState: input.fromState,
        toState: input.toState,
        reason: input.reason,
        ...(input.durationMs !== undefined && { durationMs: input.durationMs }),
        ...(input.attempt !== undefined && { attempt: input.attempt }),
        ...(input.retryable !== undefined && { retryable: input.retryable }),
        ...(input.fallback !== undefined && { fallback: input.fallback }),
      },
      safeTrustedContext(input.context),
    );
  } catch {
    void 0;
  }
}
