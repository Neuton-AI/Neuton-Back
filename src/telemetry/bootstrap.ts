import { register } from 'node:module';
import type { Attributes, Context } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import type { Resource } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  type ReadableSpan,
  type Sampler,
  SimpleSpanProcessor,
  type Span,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  createTelemetryResource,
  resolveTelemetryIdentity,
  type TelemetryIdentity,
  type TelemetryResourceOptions,
  type TelemetryServiceName,
} from './resources.js';

export type TelemetryMode = 'noop' | 'local-capture' | 'custom';

export interface TelemetryBootstrapOptions extends TelemetryResourceOptions {
  readonly localTraceEndpoint?: string;
  readonly spanProcessors?: readonly SpanProcessor[];
  readonly sampler?: Sampler;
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
  shutdown(): Promise<void>;
}

interface InternalTelemetryState {
  readonly handle: TelemetryHandle;
  readonly sdk: NodeSDK;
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

export function getTelemetryState(): TelemetryHandle | undefined {
  return globalThis.__neutonTelemetryState?.handle;
}

export async function shutdownTelemetry(): Promise<void> {
  const state = globalThis.__neutonTelemetryState;
  if (!state) return;
  state.shutdownPromise ??= state.sdk.shutdown().finally(() => {
    if (globalThis.__neutonTelemetryState === state) {
      globalThis.__neutonTelemetryState = undefined;
    }
  });
  await state.shutdownPromise;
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

  let mode: TelemetryMode = 'noop';
  let spanProcessors: SpanProcessor[] = [];

  if (options?.spanProcessors && options.spanProcessors.length > 0) {
    mode = 'custom';
    spanProcessors = options.spanProcessors.map(
      (processor) => new SanitizingSpanProcessor(processor),
    );
  } else if (localTraceEndpoint) {
    mode = 'local-capture';
    spanProcessors = [
      new SanitizingSpanProcessor(
        new SimpleSpanProcessor({
          exporter: new OTLPTraceExporter({
            url: localTraceEndpoint,
            timeoutMillis: 2_000,
          }),
        }),
      ),
    ];
  }

  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    textMapPropagator: new W3CTraceContextPropagator(),
    instrumentations,
    spanProcessors,
    metricReaders: [],
    logRecordProcessors: [],
    ...(options?.sampler ? { sampler: options.sampler } : {}),
  });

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
    shutdown: () => shutdownTelemetry(),
  };

  globalThis.__neutonTelemetryState = { handle, sdk };
  return handle;
}

if (process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT !== '1') {
  initTelemetry();
}
