import { register } from 'node:module';
import {
  type Attributes,
  type Context,
  logs,
  metrics,
  trace,
} from '@opentelemetry/api';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import type { Resource } from '@opentelemetry/resources';
import type { LogRecordProcessor } from '@opentelemetry/sdk-logs';
import {
  AggregationType,
  type IMetricReader,
} from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import type {
  ReadableSpan,
  Sampler,
  Span,
  SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { METRIC_HTTP_SERVER_REQUEST_DURATION } from '@opentelemetry/semantic-conventions';
import {
  installSilentOtelDiagnostics,
  type RecoveryProbeFn,
  TelemetryDeliveryRegistry,
  type TelemetrySignal,
} from './delivery-state.js';
import {
  buildTelemetryPipelines,
  deliveryPoliciesFromConfig,
  raceWithBoundedTimeout,
  resolveTelemetryExportConfig,
  type TelemetryCustomExporters,
  type TelemetryExportConfigOverrides,
} from './exporters.js';
import { HttpTraceContextPropagator } from './http-propagation.js';
import {
  createTelemetryResource,
  resolveTelemetryIdentity,
  type TelemetryIdentity,
  type TelemetryResourceOptions,
  type TelemetryServiceName,
} from './resources.js';

import {
  createTelemetrySampler,
  incomingSamplingAttributes,
} from './sampling.js';

export type TelemetryMode = 'noop' | 'local-capture' | 'otlp' | 'custom';

export interface TelemetryBootstrapOptions extends TelemetryResourceOptions {
  readonly localTraceEndpoint?: string;
  readonly spanProcessors?: readonly SpanProcessor[];
  readonly logRecordProcessors?: readonly LogRecordProcessor[];
  readonly metricReaders?: readonly IMetricReader[];
  readonly sampler?: Sampler;
  readonly delivery?: TelemetryDeliveryRegistry;
  readonly exportConfig?: TelemetryExportConfigOverrides;
  readonly exporters?: TelemetryCustomExporters;
  readonly probeFns?: Partial<Record<TelemetrySignal, RecoveryProbeFn>>;
}

export interface TelemetryHandle {
  readonly initialized: boolean;
  readonly initCount: number;
  readonly mode: TelemetryMode;
  readonly identity: TelemetryIdentity;
  readonly resource: Resource;
  readonly instrumentations: readonly string[];
  readonly esmHookRegistered: boolean;
  readonly sourceMapsEnabled: boolean;
  readonly localTraceEndpoint?: string;
  readonly delivery: TelemetryDeliveryRegistry;
  readonly enabledSignals: readonly TelemetrySignal[];
  readonly configWarnings: readonly string[];
  shutdown(): Promise<void>;
}

interface InternalTelemetryState {
  readonly handle: TelemetryHandle;
  readonly sdk: NodeSDK;
  readonly shutdownTimeoutMs: number;
  shutdownPromise?: Promise<void>;
}

declare global {
  var __neutonTelemetryState: InternalTelemetryState | undefined;
  var __neutonTelemetryEsmHookRegistered: boolean | undefined;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const BLOCKED_SPAN_ATTRIBUTES = new Set([
  'url.path',
  'url.query',
  'url.full',
  'url.fragment',
  'http.url',
  'http.target',
  'http.user_agent',
  'user_agent.original',
  'client.address',
  'client.port',
  'network.peer.address',
  'network.peer.port',
  'db.statement',
  'db.query.text',
  'messaging.message.id',
  'messaging.message.body',
  'exception.message',
  'exception.stacktrace',
]);

const BLOCKED_ATTRIBUTE_PREFIXES = [
  'http.request.header.',
  'http.response.header.',
  'db.query.parameter.',
  'messaging.message.body.',
] as const;

const ESM_INSTRUMENTED_MODULES = ['http', 'https'] as const;

function isBlockedAttributeKey(key: string): boolean {
  if (BLOCKED_SPAN_ATTRIBUTES.has(key)) return true;
  return BLOCKED_ATTRIBUTE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function sanitizeSpanAttributes(attributes: Attributes): Attributes {
  const safe: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || isBlockedAttributeKey(key)) continue;
    safe[key] = value;
  }
  return safe;
}

function sanitizeReadableSpan(span: ReadableSpan): ReadableSpan {
  const safeEvents = span.events
    .filter((event) => event.name !== 'exception')
    .map((event) => ({
      ...event,
      ...(event.attributes
        ? { attributes: sanitizeSpanAttributes(event.attributes) }
        : {}),
    }));

  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext
      ? { parentSpanContext: span.parentSpanContext }
      : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    status: { code: span.status.code },
    attributes: sanitizeSpanAttributes(span.attributes),
    links: span.links,
    events: safeEvents,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

export class SanitizingSpanProcessor implements SpanProcessor {
  readonly #delegate: SpanProcessor;

  constructor(delegate: SpanProcessor) {
    this.#delegate = delegate;
  }

  onStart(span: Span, parentContext: Context): void {
    this.#delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    this.#delegate.onEnd(sanitizeReadableSpan(span));
  }

  forceFlush(): Promise<void> {
    return this.#delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.#delegate.shutdown();
  }
}

export function resolveLocalTraceEndpoint(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return undefined;
  return parsed.href;
}

export function createApprovedInstrumentations(
  serviceName: TelemetryServiceName,
): Instrumentation[] {
  if (serviceName === 'neuton-worker') {
    return [];
  }
  return [
    new HttpInstrumentation({
      disableIncomingRequestInstrumentation: false,
      startIncomingSpanHook: incomingSamplingAttributes,
      disableOutgoingRequestInstrumentation: true,
      enableSyntheticSourceDetection: false,
      headersToSpanAttributes: {
        client: { requestHeaders: [], responseHeaders: [] },
        server: { requestHeaders: [], responseHeaders: [] },
      },
    }),
  ];
}

function enableMappedStacks(): boolean {
  process.setSourceMapsEnabled(true);
  return process.sourceMapsEnabled;
}

function ensureEsmInstrumentationHook(): boolean {
  if (globalThis.__neutonTelemetryEsmHookRegistered) return true;
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, {
    data: {
      include: [...ESM_INSTRUMENTED_MODULES],
    },
  });
  globalThis.__neutonTelemetryEsmHookRegistered = true;
  return true;
}

export {
  getTelemetryDeliveryState,
  getTelemetryState,
  isApplicationLoggingSilenced,
} from './active.js';

export async function shutdownTelemetry(): Promise<void> {
  const state = globalThis.__neutonTelemetryState;
  if (!state) return;
  state.shutdownPromise ??= (async () => {
    state.handle.delivery.dispose();
    const shutdownWork = state.sdk.shutdown().catch(() => {
      return;
    });
    await raceWithBoundedTimeout(shutdownWork, state.shutdownTimeoutMs);
  })().finally(() => {
    if (globalThis.__neutonTelemetryState === state) {
      globalThis.__neutonTelemetryState = undefined;
    }
    trace.disable();
    metrics.disable();
    logs.disable();
  });
  await state.shutdownPromise;
}

function buildEffectiveExportOverrides(
  options: TelemetryBootstrapOptions | undefined,
  localTraceEndpoint: string | undefined,
): TelemetryExportConfigOverrides {
  const base = options?.exportConfig;
  const logsOverride =
    options?.exporters?.logs && base?.logs?.enabled === undefined
      ? { ...base?.logs, enabled: true }
      : base?.logs;
  const tracesOverride =
    options?.exporters?.traces && base?.traces?.enabled === undefined
      ? { ...base?.traces, enabled: true }
      : base?.traces;
  const metricsOverride =
    options?.exporters?.metrics && base?.metrics?.enabled === undefined
      ? { ...base?.metrics, enabled: true }
      : base?.metrics;

  return {
    ...base,
    ...(logsOverride ? { logs: logsOverride } : {}),
    ...(tracesOverride ? { traces: tracesOverride } : {}),
    ...(metricsOverride ? { metrics: metricsOverride } : {}),
    ...(localTraceEndpoint ? { localTraceEndpoint } : {}),
  };
}

function resolveTelemetryMode(
  hasCustomInputs: boolean,
  hasRemoteExporter: boolean,
  hasLocalLoopbackExporter: boolean,
): TelemetryMode {
  if (hasCustomInputs) return 'custom';
  if (hasRemoteExporter) return 'otlp';
  if (hasLocalLoopbackExporter) return 'local-capture';
  return 'noop';
}

export function initTelemetry(
  options?: TelemetryBootstrapOptions,
): TelemetryHandle {
  const existing = globalThis.__neutonTelemetryState;
  if (existing) {
    return existing.handle;
  }

  const sourceMapsEnabled = enableMappedStacks();
  const sourceEnv = options?.env ?? process.env;
  const identity = resolveTelemetryIdentity(options);
  const resource = createTelemetryResource(identity);
  const instrumentations = createApprovedInstrumentations(identity.serviceName);
  const esmHookRegistered =
    instrumentations.length > 0
      ? ensureEsmInstrumentationHook()
      : Boolean(globalThis.__neutonTelemetryEsmHookRegistered);

  const localTraceEndpoint = resolveLocalTraceEndpoint(
    options?.localTraceEndpoint ??
      sourceEnv.NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT,
  );

  const exportConfig = resolveTelemetryExportConfig(
    sourceEnv,
    buildEffectiveExportOverrides(options, localTraceEndpoint),
  );
  const delivery =
    options?.delivery ??
    new TelemetryDeliveryRegistry(deliveryPoliciesFromConfig(exportConfig));

  const pipelines = buildTelemetryPipelines(exportConfig, delivery, {
    ...(options?.exporters ? { exporters: options.exporters } : {}),
    ...(options?.probeFns ? { probeFns: options.probeFns } : {}),
  });

  const hasCustomSpanProcessors = Boolean(
    options?.spanProcessors && options.spanProcessors.length > 0,
  );
  const hasCustomLogProcessors = Boolean(
    options?.logRecordProcessors && options.logRecordProcessors.length > 0,
  );
  const hasCustomMetricReaders = Boolean(
    options?.metricReaders && options.metricReaders.length > 0,
  );
  const hasCustomExporters = Boolean(
    options?.exporters?.logs ||
      options?.exporters?.traces ||
      options?.exporters?.metrics,
  );

  const rawSpanProcessors = hasCustomSpanProcessors
    ? [...(options?.spanProcessors ?? [])]
    : pipelines.spanProcessors;
  const spanProcessors = rawSpanProcessors.map(
    (processor) => new SanitizingSpanProcessor(processor),
  );
  const logRecordProcessors = hasCustomLogProcessors
    ? [...(options?.logRecordProcessors ?? [])]
    : pipelines.logRecordProcessors;
  const metricReaders = hasCustomMetricReaders
    ? [...(options?.metricReaders ?? [])]
    : pipelines.metricReaders;

  const mode = resolveTelemetryMode(
    hasCustomSpanProcessors ||
      hasCustomLogProcessors ||
      hasCustomMetricReaders ||
      hasCustomExporters,
    pipelines.hasRemoteExporter,
    pipelines.hasLocalLoopbackExporter,
  );

  const enabledSignals: TelemetrySignal[] = [];
  if (logRecordProcessors.length > 0) enabledSignals.push('logs');
  if (spanProcessors.length > 0) enabledSignals.push('traces');
  if (metricReaders.length > 0) enabledSignals.push('metrics');

  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    textMapPropagator: new HttpTraceContextPropagator(),
    instrumentations,
    spanProcessors,
    metricReaders,
    views: [
      {
        meterName: '@opentelemetry/instrumentation-http',
        instrumentName: METRIC_HTTP_SERVER_REQUEST_DURATION,
        aggregation: { type: AggregationType.DROP },
      },
    ],
    logRecordProcessors,
    sampler: options?.sampler ?? createTelemetrySampler(sourceEnv),
  });

  installSilentOtelDiagnostics(delivery);
  sdk.start();

  const handle: TelemetryHandle = {
    initialized: true,
    initCount: 1,
    mode,
    identity,
    resource,
    instrumentations: instrumentations.map((item) => item.instrumentationName),
    esmHookRegistered,
    sourceMapsEnabled,
    ...(localTraceEndpoint ? { localTraceEndpoint } : {}),
    delivery,
    enabledSignals,
    configWarnings: exportConfig.configWarnings,
    shutdown: () => shutdownTelemetry(),
  };

  globalThis.__neutonTelemetryState = {
    handle,
    sdk,
    shutdownTimeoutMs: exportConfig.shutdownTimeoutMs,
  };
  return handle;
}

if (process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT !== '1') {
  initTelemetry();
}
