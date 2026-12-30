import { context } from '@opentelemetry/api';
import {
  type ExportResult,
  ExportResultCode,
  hrTime,
  suppressTracing,
} from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type {
  LogRecordExporter,
  LogRecordProcessor,
  ReadableLogRecord,
  ReadWriteLogRecord,
} from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  type IMetricReader,
  type MetricData,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type {
  ReadableSpan,
  SpanExporter,
  SpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  DEFAULT_SIGNAL_DELIVERY_POLICY,
  type DeliveryFailureReason,
  isInsideTelemetryExport,
  type RecoveryProbeFn,
  runInsideExportGuard,
  type SignalDeliveryController,
  type TelemetryDeliveryPolicySet,
  type TelemetryDeliveryRegistry,
  type TelemetrySignal,
} from './delivery-state.js';

export const DEFAULT_TELEMETRY_LIMITS = {
  exportTimeoutMs: 3_000,
  shutdownTimeoutMs: 3_000,
  logsMaxQueueSize: 512,
  logsMaxBatchSize: 64,
  logsScheduledDelayMs: 1_000,
  tracesMaxQueueSize: 512,
  tracesMaxBatchSize: 64,
  tracesScheduledDelayMs: 2_000,
  metricsExportIntervalMs: 30_000,
  metricsMaxBatchSize: 256,
  metricsCardinalityLimit: 500,
  failureConfirmationThreshold:
    DEFAULT_SIGNAL_DELIVERY_POLICY.failureConfirmationThreshold,
  probeIntervalMs: DEFAULT_SIGNAL_DELIVERY_POLICY.probeIntervalMs,
  probeTimeoutMs: DEFAULT_SIGNAL_DELIVERY_POLICY.probeTimeoutMs,
} as const;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const SIGNAL_OTLP_PATHS: Record<TelemetrySignal, string> = {
  logs: '/v1/logs',
  traces: '/v1/traces',
  metrics: '/v1/metrics',
};

const EMPTY_OTLP_PROBE_BODIES: Record<TelemetrySignal, string> = {
  logs: '{"resourceLogs":[]}',
  traces: '{"resourceSpans":[]}',
  metrics: '{"resourceMetrics":[]}',
};

export interface ResolvedBatchSignalConfig {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly isLocalLoopback: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly maxQueueSize: number;
  readonly maxExportBatchSize: number;
  readonly scheduledDelayMs: number;
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly failureConfirmationThreshold: number;
  readonly probeIntervalMs: number;
  readonly probeTimeoutMs: number;
}

export interface ResolvedMetricsSignalConfig {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly isLocalLoopback: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly exportIntervalMs: number;
  readonly maxExportBatchSize: number;
  readonly cardinalityLimit: number;
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly failureConfirmationThreshold: number;
  readonly probeIntervalMs: number;
  readonly probeTimeoutMs: number;
}

export interface TelemetryExportConfig {
  readonly logs: ResolvedBatchSignalConfig;
  readonly traces: ResolvedBatchSignalConfig;
  readonly metrics: ResolvedMetricsSignalConfig;
  readonly shutdownTimeoutMs: number;
  readonly configWarnings: readonly string[];
}

export interface TelemetryExportConfigOverrides {
  readonly logs?: Partial<ResolvedBatchSignalConfig>;
  readonly traces?: Partial<ResolvedBatchSignalConfig>;
  readonly metrics?: Partial<ResolvedMetricsSignalConfig>;
  readonly shutdownTimeoutMs?: number;
  readonly localTraceEndpoint?: string;
}

export interface TelemetryCustomExporters {
  readonly logs?: LogRecordExporter;
  readonly traces?: SpanExporter;
  readonly metrics?: PushMetricExporter;
}

export interface BuiltTelemetryPipelines {
  readonly logRecordProcessors: LogRecordProcessor[];
  readonly spanProcessors: SpanProcessor[];
  readonly metricReaders: IMetricReader[];
  readonly hasLocalLoopbackExporter: boolean;
  readonly hasRemoteExporter: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function parseValidatedEndpoint(
  raw: string,
  allowLoopbackHttp: boolean,
):
  | { readonly ok: true; readonly href: string; readonly isLoopback: boolean }
  | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!URL.canParse(trimmed)) {
    return { ok: false, message: 'Expected a valid URL' };
  }
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      message: 'Telemetry endpoint URLs must not contain embedded credentials',
    };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'https:') {
    return { ok: true, href: parsed.href, isLoopback: loopback };
  }
  if (allowLoopbackHttp && parsed.protocol === 'http:' && loopback) {
    return { ok: true, href: parsed.href, isLoopback: true };
  }
  return {
    ok: false,
    message: allowLoopbackHttp
      ? 'Expected HTTPS without credentials, or a localhost HTTP URL for development or tests'
      : 'Expected an HTTPS URL without credentials in production',
  };
}

function deriveSignalEndpoint(
  baseEndpoint: string,
  signal: TelemetrySignal,
): string {
  const parsed = new URL(baseEndpoint);
  const suffix = SIGNAL_OTLP_PATHS[signal];
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = basePath.endsWith(suffix)
    ? basePath
    : `${basePath}${suffix}`;
  return parsed.href;
}

function buildOtlpHeaders(
  user: string | undefined,
  token: string | undefined,
): Record<string, string> {
  if (!token) return {};
  if (user) {
    const encoded = Buffer.from(`${user}:${token}`, 'utf8').toString('base64');
    return { Authorization: `Basic ${encoded}` };
  }
  return { Authorization: `Bearer ${token}` };
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function parseBoundedIntEnv(
  raw: string | undefined,
  min: number,
  max: number,
  fallback: number,
  warnings: string[],
  key: string,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    warnings.push(`invalid_${key.toLowerCase()}`);
    return fallback;
  }
  return parsed;
}

function resolveSignalEndpointSafe(
  signal: TelemetrySignal,
  enabled: boolean,
  specificRaw: string | undefined,
  baseRaw: string | undefined,
  allowLoopbackHttp: boolean,
  isProduction: boolean,
  hasToken: boolean,
  warnings: string[],
): {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly isLocalLoopback: boolean;
} {
  if (!enabled) {
    return { enabled: false, isLocalLoopback: false };
  }
  const candidate = specificRaw?.trim() || undefined;
  const base = baseRaw?.trim() || undefined;
  if (!candidate && !base) {
    warnings.push(`missing_${signal}_endpoint`);
    return { enabled: false, isLocalLoopback: false };
  }
  const checked = parseValidatedEndpoint(
    candidate ?? base ?? '',
    allowLoopbackHttp,
  );
  if (!checked.ok) {
    warnings.push(`invalid_${signal}_endpoint`);
    return { enabled: false, isLocalLoopback: false };
  }
  if ((isProduction || !checked.isLoopback) && !hasToken) {
    warnings.push(`missing_${signal}_token`);
    return { enabled: false, isLocalLoopback: false };
  }
  return {
    enabled: true,
    endpoint: candidate
      ? checked.href
      : deriveSignalEndpoint(checked.href, signal),
    isLocalLoopback: checked.isLoopback,
  };
}

function resolveLoopbackTraceFallback(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!isLoopbackHost(parsed.hostname)) return undefined;
  return parsed.href;
}

export function resolveTelemetryExportConfig(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  overrides?: TelemetryExportConfigOverrides,
): TelemetryExportConfig {
  const warnings: string[] = [];
  const isProduction = sourceEnv.NODE_ENV?.trim() === 'production';
  const allowLoopbackHttp = !isProduction;
  const user = sourceEnv.TELEMETRY_OTLP_USER?.trim() || undefined;
  const token = sourceEnv.TELEMETRY_OTLP_TOKEN?.trim();
  const validToken = token && /^[\x20-\x7e]+$/.test(token) ? token : undefined;
  const headers = buildOtlpHeaders(user, validToken);
  const hasToken = Boolean(validToken);

  const exportTimeoutMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_EXPORT_TIMEOUT_MS,
    100,
    30_000,
    DEFAULT_TELEMETRY_LIMITS.exportTimeoutMs,
    warnings,
    'TELEMETRY_EXPORT_TIMEOUT_MS',
  );
  const shutdownTimeoutMs =
    overrides?.shutdownTimeoutMs ??
    parseBoundedIntEnv(
      sourceEnv.TELEMETRY_SHUTDOWN_TIMEOUT_MS,
      100,
      15_000,
      DEFAULT_TELEMETRY_LIMITS.shutdownTimeoutMs,
      warnings,
      'TELEMETRY_SHUTDOWN_TIMEOUT_MS',
    );
  const failureConfirmationThreshold = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_FAILURE_THRESHOLD,
    1,
    20,
    DEFAULT_TELEMETRY_LIMITS.failureConfirmationThreshold,
    warnings,
    'TELEMETRY_FAILURE_THRESHOLD',
  );
  const probeIntervalMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_RECOVERY_PROBE_INTERVAL_MS,
    25,
    300_000,
    DEFAULT_TELEMETRY_LIMITS.probeIntervalMs,
    warnings,
    'TELEMETRY_RECOVERY_PROBE_INTERVAL_MS',
  );
  const probeTimeoutMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_RECOVERY_PROBE_TIMEOUT_MS,
    50,
    10_000,
    DEFAULT_TELEMETRY_LIMITS.probeTimeoutMs,
    warnings,
    'TELEMETRY_RECOVERY_PROBE_TIMEOUT_MS',
  );

  const logsMaxQueueSize = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_LOGS_MAX_QUEUE_SIZE,
    1,
    10_000,
    DEFAULT_TELEMETRY_LIMITS.logsMaxQueueSize,
    warnings,
    'TELEMETRY_LOGS_MAX_QUEUE_SIZE',
  );
  const logsMaxBatchSize = Math.min(
    logsMaxQueueSize,
    parseBoundedIntEnv(
      sourceEnv.TELEMETRY_LOGS_MAX_BATCH_SIZE,
      1,
      2_048,
      DEFAULT_TELEMETRY_LIMITS.logsMaxBatchSize,
      warnings,
      'TELEMETRY_LOGS_MAX_BATCH_SIZE',
    ),
  );
  const logsScheduledDelayMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_LOGS_SCHEDULED_DELAY_MS,
    10,
    60_000,
    DEFAULT_TELEMETRY_LIMITS.logsScheduledDelayMs,
    warnings,
    'TELEMETRY_LOGS_SCHEDULED_DELAY_MS',
  );

  const tracesMaxQueueSize = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_TRACES_MAX_QUEUE_SIZE,
    1,
    10_000,
    DEFAULT_TELEMETRY_LIMITS.tracesMaxQueueSize,
    warnings,
    'TELEMETRY_TRACES_MAX_QUEUE_SIZE',
  );
  const tracesMaxBatchSize = Math.min(
    tracesMaxQueueSize,
    parseBoundedIntEnv(
      sourceEnv.TELEMETRY_TRACES_MAX_BATCH_SIZE,
      1,
      2_048,
      DEFAULT_TELEMETRY_LIMITS.tracesMaxBatchSize,
      warnings,
      'TELEMETRY_TRACES_MAX_BATCH_SIZE',
    ),
  );
  const tracesScheduledDelayMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_TRACES_SCHEDULED_DELAY_MS,
    10,
    60_000,
    DEFAULT_TELEMETRY_LIMITS.tracesScheduledDelayMs,
    warnings,
    'TELEMETRY_TRACES_SCHEDULED_DELAY_MS',
  );

  const metricsExportIntervalMs = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_METRICS_EXPORT_INTERVAL_MS,
    100,
    300_000,
    DEFAULT_TELEMETRY_LIMITS.metricsExportIntervalMs,
    warnings,
    'TELEMETRY_METRICS_EXPORT_INTERVAL_MS',
  );
  const metricsMaxBatchSize = parseBoundedIntEnv(
    sourceEnv.TELEMETRY_METRICS_MAX_BATCH_SIZE,
    1,
    2_048,
    DEFAULT_TELEMETRY_LIMITS.metricsMaxBatchSize,
    warnings,
    'TELEMETRY_METRICS_MAX_BATCH_SIZE',
  );

  const logsEndpointState = resolveSignalEndpointSafe(
    'logs',
    parseBoolEnv(sourceEnv.TELEMETRY_LOGS_ENABLED),
    sourceEnv.TELEMETRY_OTLP_LOGS_ENDPOINT,
    sourceEnv.TELEMETRY_OTLP_ENDPOINT,
    allowLoopbackHttp,
    isProduction,
    hasToken,
    warnings,
  );

  const tracesExplicitEnabled = parseBoolEnv(
    sourceEnv.TELEMETRY_TRACES_ENABLED,
  );
  const localTraceFallback = resolveLoopbackTraceFallback(
    overrides?.localTraceEndpoint ??
      sourceEnv.NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT,
  );
  const tracesEndpointState = tracesExplicitEnabled
    ? resolveSignalEndpointSafe(
        'traces',
        true,
        sourceEnv.TELEMETRY_OTLP_TRACES_ENDPOINT,
        sourceEnv.TELEMETRY_OTLP_ENDPOINT,
        allowLoopbackHttp,
        isProduction,
        hasToken,
        warnings,
      )
    : localTraceFallback
      ? {
          enabled: true,
          endpoint: localTraceFallback,
          isLocalLoopback: true,
        }
      : { enabled: false, isLocalLoopback: false };

  const metricsEndpointState = resolveSignalEndpointSafe(
    'metrics',
    parseBoolEnv(sourceEnv.TELEMETRY_METRICS_ENABLED),
    sourceEnv.TELEMETRY_OTLP_METRICS_ENDPOINT,
    sourceEnv.TELEMETRY_OTLP_ENDPOINT,
    allowLoopbackHttp,
    isProduction,
    hasToken,
    warnings,
  );

  const logs: ResolvedBatchSignalConfig = {
    enabled: logsEndpointState.enabled,
    ...(logsEndpointState.endpoint
      ? { endpoint: logsEndpointState.endpoint }
      : {}),
    isLocalLoopback: logsEndpointState.isLocalLoopback,
    headers,
    maxQueueSize: logsMaxQueueSize,
    maxExportBatchSize: logsMaxBatchSize,
    scheduledDelayMs: logsScheduledDelayMs,
    exportTimeoutMs,
    shutdownTimeoutMs,
    failureConfirmationThreshold,
    probeIntervalMs,
    probeTimeoutMs,
    ...overrides?.logs,
  };

  const traces: ResolvedBatchSignalConfig = {
    enabled: tracesEndpointState.enabled,
    ...(tracesEndpointState.endpoint
      ? { endpoint: tracesEndpointState.endpoint }
      : {}),
    isLocalLoopback: tracesEndpointState.isLocalLoopback,
    headers,
    maxQueueSize: tracesMaxQueueSize,
    maxExportBatchSize: tracesMaxBatchSize,
    scheduledDelayMs: tracesScheduledDelayMs,
    exportTimeoutMs,
    shutdownTimeoutMs,
    failureConfirmationThreshold,
    probeIntervalMs,
    probeTimeoutMs,
    ...overrides?.traces,
  };

  const metrics: ResolvedMetricsSignalConfig = {
    enabled: metricsEndpointState.enabled,
    ...(metricsEndpointState.endpoint
      ? { endpoint: metricsEndpointState.endpoint }
      : {}),
    isLocalLoopback: metricsEndpointState.isLocalLoopback,
    headers,
    exportIntervalMs: metricsExportIntervalMs,
    maxExportBatchSize: metricsMaxBatchSize,
    cardinalityLimit: DEFAULT_TELEMETRY_LIMITS.metricsCardinalityLimit,
    exportTimeoutMs,
    shutdownTimeoutMs,
    failureConfirmationThreshold,
    probeIntervalMs,
    probeTimeoutMs,
    ...overrides?.metrics,
  };

  return {
    logs,
    traces,
    metrics,
    shutdownTimeoutMs,
    configWarnings: warnings,
  };
}

export function deliveryPoliciesFromConfig(
  config: TelemetryExportConfig,
): TelemetryDeliveryPolicySet {
  return {
    logs: {
      enabled: config.logs.enabled,
      failureConfirmationThreshold: config.logs.failureConfirmationThreshold,
      probeIntervalMs: config.logs.probeIntervalMs,
      probeTimeoutMs: config.logs.probeTimeoutMs,
    },
    traces: {
      enabled: config.traces.enabled,
      failureConfirmationThreshold: config.traces.failureConfirmationThreshold,
      probeIntervalMs: config.traces.probeIntervalMs,
      probeTimeoutMs: config.traces.probeTimeoutMs,
    },
    metrics: {
      enabled: config.metrics.enabled,
      failureConfirmationThreshold: config.metrics.failureConfirmationThreshold,
      probeIntervalMs: config.metrics.probeIntervalMs,
      probeTimeoutMs: config.metrics.probeTimeoutMs,
    },
  };
}

export function raceWithBoundedTimeout(
  operation: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolveRace) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRace(completed);
    };
    const timer = setTimeout(
      () => {
        finish(false);
      },
      Math.max(1, Math.trunc(timeoutMs)),
    );
    operation.then(
      () => {
        finish(true);
      },
      () => {
        finish(true);
      },
    );
  });
}

function classifyExportError(error: unknown): DeliveryFailureReason {
  if (error instanceof Error) {
    const combined = `${error.name} ${error.message}`.toLowerCase();
    if (
      combined.includes('timeout') ||
      combined.includes('timed out') ||
      combined.includes('abort') ||
      combined.includes('etimedout')
    ) {
      return 'timeout';
    }
    if (
      combined.includes('econnrefused') ||
      combined.includes('econnreset') ||
      combined.includes('enotfound') ||
      combined.includes('epipe') ||
      combined.includes('socket hang up') ||
      combined.includes('fetch failed')
    ) {
      return 'network';
    }
    return 'rejected';
  }
  return 'rejected';
}

export function createOtlpQuietProbe(
  signal: TelemetrySignal,
  url: string,
  headers: Readonly<Record<string, string>>,
): RecoveryProbeFn {
  return async (abortSignal: AbortSignal): Promise<boolean> => {
    return context.with(suppressTracing(context.active()), async () => {
      try {
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            ...headers,
          },
          body: EMPTY_OTLP_PROBE_BODIES[signal],
          signal: abortSignal,
        });
        await response.body?.cancel().catch(() => {
          return;
        });
        return response.ok;
      } catch {
        return false;
      }
    });
  };
}

interface BatchExporterAdapter<T> {
  export(items: T[], resultCallback: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}

export interface BoundedBatchOptions {
  readonly maxQueueSize: number;
  readonly maxExportBatchSize: number;
  readonly scheduledDelayMs: number;
  readonly exportTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
}

class BoundedBatchQueue<T> {
  readonly #exporter: BatchExporterAdapter<T>;
  readonly #controller: SignalDeliveryController;
  readonly #maxQueueSize: number;
  readonly #maxExportBatchSize: number;
  readonly #scheduledDelayMs: number;
  readonly #exportTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #queue: T[] = [];
  readonly #unsubscribeOutage: () => void;
  #timer: NodeJS.Timeout | undefined;
  #drainPromise: Promise<void> | undefined;
  #shutdown = false;

  constructor(
    exporter: BatchExporterAdapter<T>,
    controller: SignalDeliveryController,
    options: BoundedBatchOptions,
  ) {
    this.#exporter = exporter;
    this.#controller = controller;
    this.#maxQueueSize = Math.max(1, Math.trunc(options.maxQueueSize));
    this.#maxExportBatchSize = Math.max(
      1,
      Math.min(this.#maxQueueSize, Math.trunc(options.maxExportBatchSize)),
    );
    this.#scheduledDelayMs = Math.max(10, Math.trunc(options.scheduledDelayMs));
    this.#exportTimeoutMs = Math.max(50, Math.trunc(options.exportTimeoutMs));
    this.#shutdownTimeoutMs = Math.max(
      50,
      Math.trunc(options.shutdownTimeoutMs),
    );
    this.#unsubscribeOutage = this.#controller.onOutageConfirmed(() => {
      this.discardAllForOutage();
    });
  }

  get queuedCount(): number {
    return this.#queue.length;
  }

  enqueue(item: T): void {
    if (this.#shutdown || !this.#controller.isEnabled()) return;
    if (isInsideTelemetryExport()) return;
    if (this.#controller.isOutage()) {
      this.#controller.recordDroppedOutage(1);
      return;
    }
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#controller.recordDroppedQueueFull(1);
      return;
    }
    this.#queue.push(item);
    if (this.#queue.length >= this.#maxExportBatchSize) {
      this.#triggerFlush();
      return;
    }
    this.#scheduleTimer();
  }

  discardAllForOutage(): void {
    this.#clearTimer();
    const discarded = this.#queue.length;
    if (discarded > 0) {
      this.#queue.length = 0;
      this.#controller.recordDroppedOutage(discarded);
    }
  }

  async forceFlush(timeoutMs?: number): Promise<void> {
    if (this.#controller.isOutage() || !this.#controller.isEnabled()) {
      this.discardAllForOutage();
      return;
    }
    const budget = timeoutMs ?? this.#shutdownTimeoutMs;
    this.#clearTimer();
    const work = (async () => {
      await this.#flushQueued();
      if (this.#exporter.forceFlush) {
        await this.#exporter.forceFlush().catch(() => {
          return;
        });
      }
    })();
    await raceWithBoundedTimeout(work, budget);
  }

  async shutdown(): Promise<void> {
    if (this.#shutdown) return;
    this.#shutdown = true;
    this.#clearTimer();
    this.#unsubscribeOutage();

    if (this.#controller.isOutage() || !this.#controller.isEnabled()) {
      this.discardAllForOutage();
      await raceWithBoundedTimeout(
        this.#exporter.shutdown().catch(() => {
          return;
        }),
        this.#shutdownTimeoutMs,
      );
      return;
    }

    const work = (async () => {
      await this.#drainPromise;
      await this.#flushQueued(true);
      await this.#exporter.shutdown().catch(() => {
        return;
      });
    })();
    const completed = await raceWithBoundedTimeout(
      work,
      this.#shutdownTimeoutMs,
    );
    if (!completed) {
      this.#controller.recordDroppedExportFailure(this.#queue.length);
      this.#queue.length = 0;
    }
  }

  #clearTimer(): void {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #scheduleTimer(): void {
    if (this.#timer || this.#shutdown || this.#controller.isOutage()) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#triggerFlush();
    }, this.#scheduledDelayMs);
    this.#timer.unref();
  }

  #triggerFlush(): void {
    this.#clearTimer();
    this.#flushQueued().catch(() => {
      return;
    });
  }

  #flushQueued(allowDuringShutdown = false): Promise<void> {
    if (this.#drainPromise) {
      return this.#drainPromise;
    }
    const promise = Promise.resolve()
      .then(() => this.#drainLoop(allowDuringShutdown))
      .finally(() => {
        this.#drainPromise = undefined;
      });
    this.#drainPromise = promise;
    return promise;
  }

  async #drainLoop(allowDuringShutdown: boolean): Promise<void> {
    while (
      this.#queue.length > 0 &&
      this.#controller.isHealthy() &&
      (!this.#shutdown || allowDuringShutdown)
    ) {
      const batch = this.#queue.splice(0, this.#maxExportBatchSize);
      if (batch.length === 0) break;
      await this.#exportBatchBounded(batch);
    }
    if (this.#controller.isOutage()) {
      this.discardAllForOutage();
    }
  }

  #exportBatchBounded(batch: T[]): Promise<void> {
    return new Promise<void>((resolveExport) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveExport();
      };

      const fail = (reason: DeliveryFailureReason) => {
        if (settled) return;
        this.#controller.recordFailure(reason, batch.length);
        finish();
      };

      const timer = setTimeout(() => {
        fail('timeout');
      }, this.#exportTimeoutMs);
      timer.unref();

      try {
        runInsideExportGuard(() => {
          context.with(suppressTracing(context.active()), () => {
            this.#exporter.export(batch, (result) => {
              if (settled) return;
              if (result.code === ExportResultCode.SUCCESS) {
                this.#controller.recordSuccess(batch.length);
                finish();
              } else {
                fail(classifyExportError(result.error));
              }
            });
          });
        });
      } catch (error) {
        fail(classifyExportError(error));
      }
    });
  }
}

export class BoundedBatchSpanProcessor implements SpanProcessor {
  readonly #batchQueue: BoundedBatchQueue<ReadableSpan>;

  constructor(
    exporter: SpanExporter,
    controller: SignalDeliveryController,
    options: BoundedBatchOptions,
  ) {
    this.#batchQueue = new BoundedBatchQueue(exporter, controller, options);
  }

  get queuedCount(): number {
    return this.#batchQueue.queuedCount;
  }

  onStart(): void {
    return;
  }

  onEnd(span: ReadableSpan): void {
    this.#batchQueue.enqueue(span);
  }

  forceFlush(): Promise<void> {
    return this.#batchQueue.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.#batchQueue.shutdown();
  }
}

export class BoundedBatchLogProcessor implements LogRecordProcessor {
  readonly #batchQueue: BoundedBatchQueue<ReadableLogRecord>;

  constructor(
    exporter: LogRecordExporter,
    controller: SignalDeliveryController,
    options: BoundedBatchOptions,
  ) {
    this.#batchQueue = new BoundedBatchQueue(exporter, controller, options);
  }

  get queuedCount(): number {
    return this.#batchQueue.queuedCount;
  }

  onEmit(logRecord: ReadWriteLogRecord): void {
    this.#batchQueue.enqueue(logRecord);
  }

  forceFlush(): Promise<void> {
    return this.#batchQueue.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.#batchQueue.shutdown();
  }
}

function countMetricPoints(metrics: ResourceMetrics): number {
  let count = 0;
  for (const scope of metrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      count += metric.dataPoints.length;
    }
  }
  return count;
}

function filterMetricPoints<T extends MetricData>(
  metric: T,
  keep: (point: MetricData['dataPoints'][number]) => boolean,
): T {
  return { ...metric, dataPoints: metric.dataPoints.filter(keep) };
}

export class BoundedPushMetricExporter implements PushMetricExporter {
  readonly #delegate: PushMetricExporter;
  readonly #controller: SignalDeliveryController;
  readonly #exportTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #unsubscribeRecovery: () => void;
  #recoveredAt: ReturnType<typeof hrTime> | undefined;

  constructor(
    delegate: PushMetricExporter,
    controller: SignalDeliveryController,
    options: {
      readonly exportTimeoutMs: number;
      readonly shutdownTimeoutMs: number;
    },
  ) {
    this.#delegate = delegate;
    this.#controller = controller;
    this.#exportTimeoutMs = Math.max(50, Math.trunc(options.exportTimeoutMs));
    this.#shutdownTimeoutMs = Math.max(
      50,
      Math.trunc(options.shutdownTimeoutMs),
    );
    this.#unsubscribeRecovery = controller.onRecoveryConfirmed(() => {
      this.#recoveredAt = hrTime();
    });
  }

  selectAggregationTemporality(): AggregationTemporality {
    return AggregationTemporality.DELTA;
  }

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void,
  ): void {
    let pointCount = countMetricPoints(metrics);
    if (!this.#controller.isEnabled()) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    const recoveredAt = this.#recoveredAt;
    if (recoveredAt) {
      metrics = {
        ...metrics,
        scopeMetrics: metrics.scopeMetrics
          .map((scope) => ({
            ...scope,
            metrics: scope.metrics
              .map((metric) =>
                filterMetricPoints(metric, ({ startTime }) => {
                  if (startTime[0] !== recoveredAt[0]) {
                    return startTime[0] > recoveredAt[0];
                  }
                  return startTime[1] >= recoveredAt[1];
                }),
              )
              .filter((metric) => metric.dataPoints.length > 0),
          }))
          .filter((scope) => scope.metrics.length > 0),
      };
      const remaining = countMetricPoints(metrics);
      this.#controller.recordDroppedOutage(pointCount - remaining);
      pointCount = remaining;
    }
    if (pointCount === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    if (this.#controller.isOutage()) {
      this.#controller.recordDroppedOutage(Math.max(1, pointCount));
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resultCallback({ code: ExportResultCode.SUCCESS });
    };

    const fail = (reason: DeliveryFailureReason) => {
      if (settled) return;
      this.#controller.recordFailure(reason, pointCount);
      finish();
    };
    const timer = setTimeout(() => {
      fail('timeout');
    }, this.#exportTimeoutMs);
    timer.unref();

    try {
      runInsideExportGuard(() => {
        context.with(suppressTracing(context.active()), () => {
          this.#delegate.export(metrics, (result) => {
            if (settled) return;
            if (result.code === ExportResultCode.SUCCESS) {
              this.#controller.recordSuccess(pointCount);
              finish();
            } else {
              fail(classifyExportError(result.error));
            }
          });
        });
      });
    } catch (error) {
      fail(classifyExportError(error));
    }
  }

  async forceFlush(): Promise<void> {
    if (this.#controller.isOutage() || !this.#controller.isEnabled()) {
      return;
    }
    await raceWithBoundedTimeout(
      this.#delegate.forceFlush().catch(() => {
        return;
      }),
      this.#shutdownTimeoutMs,
    );
  }

  async shutdown(): Promise<void> {
    this.#unsubscribeRecovery();
    await raceWithBoundedTimeout(
      this.#delegate.shutdown().catch(() => {
        return;
      }),
      this.#shutdownTimeoutMs,
    );
  }
}

export function createBoundedMetricReader(
  exporter: PushMetricExporter,
  controller: SignalDeliveryController,
  config: ResolvedMetricsSignalConfig,
): PeriodicExportingMetricReader {
  const effectiveTimeout = Math.min(
    config.exportTimeoutMs,
    config.exportIntervalMs,
  );
  const boundedExporter = new BoundedPushMetricExporter(exporter, controller, {
    exportTimeoutMs: effectiveTimeout,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
  });
  return new PeriodicExportingMetricReader({
    exporter: boundedExporter,
    exportIntervalMillis: config.exportIntervalMs,
    exportTimeoutMillis: effectiveTimeout,
    maxExportBatchSize: config.maxExportBatchSize,
    cardinalityLimits: {
      default: config.cardinalityLimit,
    },
  });
}

export function buildTelemetryPipelines(
  config: TelemetryExportConfig,
  registry: TelemetryDeliveryRegistry,
  overrides?: {
    readonly exporters?: TelemetryCustomExporters;
    readonly probeFns?: Partial<Record<TelemetrySignal, RecoveryProbeFn>>;
  },
): BuiltTelemetryPipelines {
  const logRecordProcessors: LogRecordProcessor[] = [];
  const spanProcessors: SpanProcessor[] = [];
  const metricReaders: IMetricReader[] = [];
  let hasLocalLoopbackExporter = false;
  let hasRemoteExporter = false;

  if (
    config.logs.enabled &&
    (overrides?.exporters?.logs || config.logs.endpoint)
  ) {
    const exporter =
      overrides?.exporters?.logs ??
      new OTLPLogExporter({
        url: config.logs.endpoint,
        headers: { ...config.logs.headers },
        timeoutMillis: config.logs.exportTimeoutMs,
        concurrencyLimit: 2,
      });
    const probe =
      overrides?.probeFns?.logs ??
      (config.logs.endpoint
        ? createOtlpQuietProbe(
            'logs',
            config.logs.endpoint,
            config.logs.headers,
          )
        : undefined);
    registry.logs.setProbe(probe);
    logRecordProcessors.push(
      new BoundedBatchLogProcessor(exporter, registry.logs, {
        maxQueueSize: config.logs.maxQueueSize,
        maxExportBatchSize: config.logs.maxExportBatchSize,
        scheduledDelayMs: config.logs.scheduledDelayMs,
        exportTimeoutMs: config.logs.exportTimeoutMs,
        shutdownTimeoutMs: config.logs.shutdownTimeoutMs,
      }),
    );
    if (config.logs.isLocalLoopback) hasLocalLoopbackExporter = true;
    else if (config.logs.endpoint) hasRemoteExporter = true;
  }

  if (
    config.traces.enabled &&
    (overrides?.exporters?.traces || config.traces.endpoint)
  ) {
    const exporter =
      overrides?.exporters?.traces ??
      new OTLPTraceExporter({
        url: config.traces.endpoint,
        headers: { ...config.traces.headers },
        timeoutMillis: config.traces.exportTimeoutMs,
        concurrencyLimit: 2,
      });
    const probe =
      overrides?.probeFns?.traces ??
      (config.traces.endpoint
        ? createOtlpQuietProbe(
            'traces',
            config.traces.endpoint,
            config.traces.headers,
          )
        : undefined);
    registry.traces.setProbe(probe);
    spanProcessors.push(
      new BoundedBatchSpanProcessor(exporter, registry.traces, {
        maxQueueSize: config.traces.maxQueueSize,
        maxExportBatchSize: config.traces.maxExportBatchSize,
        scheduledDelayMs: config.traces.scheduledDelayMs,
        exportTimeoutMs: config.traces.exportTimeoutMs,
        shutdownTimeoutMs: config.traces.shutdownTimeoutMs,
      }),
    );
    if (config.traces.isLocalLoopback) hasLocalLoopbackExporter = true;
    else if (config.traces.endpoint) hasRemoteExporter = true;
  }

  if (
    config.metrics.enabled &&
    (overrides?.exporters?.metrics || config.metrics.endpoint)
  ) {
    const exporter =
      overrides?.exporters?.metrics ??
      new OTLPMetricExporter({
        url: config.metrics.endpoint,
        headers: { ...config.metrics.headers },
        timeoutMillis: Math.min(
          config.metrics.exportTimeoutMs,
          config.metrics.exportIntervalMs,
        ),
        concurrencyLimit: 2,
      });
    const probe =
      overrides?.probeFns?.metrics ??
      (config.metrics.endpoint
        ? createOtlpQuietProbe(
            'metrics',
            config.metrics.endpoint,
            config.metrics.headers,
          )
        : undefined);
    registry.metrics.setProbe(probe);
    metricReaders.push(
      createBoundedMetricReader(exporter, registry.metrics, config.metrics),
    );
    if (config.metrics.isLocalLoopback) hasLocalLoopbackExporter = true;
    else if (config.metrics.endpoint) hasRemoteExporter = true;
  }

  return {
    logRecordProcessors,
    spanProcessors,
    metricReaders,
    hasLocalLoopbackExporter,
    hasRemoteExporter,
  };
}
