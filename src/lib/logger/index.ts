import { trace } from '@opentelemetry/api';
import { env } from '../../env.js';
import { getTelemetryState } from '../../telemetry/active.js';
import { resolveTelemetryIdentity } from '../../telemetry/resources.js';
import type {
  TelemetryEventInput,
  TrustedContext,
  TrustedEventContext,
} from './events.js';
import {
  legacyBindings,
  redactEvent,
  redactLegacy,
  withinLogByteLimit,
} from './redaction.js';
import type { Transport } from './transports/index.js';
import { createApplicationTransport } from './transports/otlp.js';
import type {
  LogContext,
  Logger,
  LoggerFactory,
  LoggerService,
  LogLevel,
  LogMeta,
} from './types.js';
import { mergeTrustedContext, validateEvent } from './validate.js';

const knownServices: ReadonlySet<LoggerService> = new Set([
  'api',
  'worker',
  'gemini',
]);

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const fallbackIdentity = resolveTelemetryIdentity();

function baseContext(service: LoggerService): TrustedEventContext {
  const activeIdentity = getTelemetryState()?.identity;
  const identity = activeIdentity ?? fallbackIdentity;
  const serviceName =
    activeIdentity?.serviceName ??
    (service === 'gemini'
      ? identity.serviceName
      : service === 'worker'
        ? 'neuton-worker'
        : 'neuton-api');
  const span = trace.getActiveSpan()?.spanContext();
  return {
    service: serviceName,
    entryPoint: serviceName === 'neuton-api' ? 'http' : 'worker',
    environment: identity.environment,
    version: identity.version,
    processId: identity.processId,
    ...(identity.instanceId && { instanceId: identity.instanceId }),
    ...(span &&
      trace.isSpanContextValid(span) && {
        trace_id: span.traceId,
        span_id: span.spanId,
        trace_flags: (span.traceFlags & 1) === 1 ? '01' : '00',
      }),
  };
}

export class LoggerImpl implements Logger {
  #minLevel: LogLevel | null;
  readonly #transport: Transport;
  readonly #bindings: LogMeta;
  readonly #service: LoggerService;

  constructor(
    transport: Transport,
    context: LogContext,
    minLevel: LogLevel | null,
    service: LoggerService = 'api',
  ) {
    this.#minLevel = minLevel;
    this.#transport = transport;
    this.#bindings = legacyBindings(context);
    this.#service = service;
  }

  get level(): LogLevel | null {
    return this.#minLevel;
  }

  set level(value: LogLevel | null) {
    this.#minLevel = value;
  }

  #enabled(level: LogLevel): boolean {
    return (
      this.#minLevel !== null &&
      LEVEL_ORDER[level] >= LEVEL_ORDER[this.#minLevel]
    );
  }

  #deliver(level: LogLevel, record: LogMeta): void {
    if (!withinLogByteLimit(record)) return;
    const name = record.event;
    this.#transport.write(
      level,
      typeof name === 'string' ? name : undefined,
      record,
    );
  }

  event(payload: TelemetryEventInput, trusted: TrustedContext = {}): void {
    if (this.#minLevel === null) return;
    try {
      const context = mergeTrustedContext(baseContext(this.#service), trusted);
      if (!context.ok) return;
      const result = validateEvent(payload, context.context);
      if (!result.ok || !this.#enabled(result.event.level)) return;
      const record = redactEvent(result.event);
      if (!record) return;
      this.#deliver(result.event.level, record);
    } catch {
      return;
    }
  }

  write(level: LogLevel, first?: unknown, second?: unknown): void {
    try {
      if (!this.#enabled(level)) return;
      this.#deliver(level, {
        ...baseContext(this.#service),
        ...this.#bindings,
        ...redactLegacy(first, second),
      });
    } catch {
      return;
    }
  }

  debug(messageOrError: string | Error, meta?: LogMeta): void;
  debug(meta: LogMeta, message?: string): void;
  debug(first?: unknown, second?: unknown): void {
    this.write('debug', first, second);
  }

  info(messageOrError: string | Error, meta?: LogMeta): void;
  info(meta: LogMeta, message?: string): void;
  info(first?: unknown, second?: unknown): void {
    this.write('info', first, second);
  }

  warn(messageOrError: string | Error, meta?: LogMeta): void;
  warn(meta: LogMeta, message?: string): void;
  warn(first?: unknown, second?: unknown): void {
    this.write('warn', first, second);
  }

  error(messageOrError: string | Error, meta?: LogMeta): void;
  error(meta: LogMeta, message?: string): void;
  error(first?: unknown, second?: unknown): void {
    this.write('error', first, second);
  }

  fatal(messageOrError: string | Error, meta?: LogMeta): void;
  fatal(meta: LogMeta, message?: string): void;
  fatal(first?: unknown, second?: unknown): void {
    this.write('fatal', first, second);
  }

  child(context: LogContext): LoggerImpl {
    return new LoggerImpl(
      this.#transport,
      { ...this.#bindings, ...legacyBindings(context) },
      this.#minLevel,
      this.#service,
    );
  }

  withDynamic(dynamic: () => LogContext): LoggerImpl;
  withDynamic(): LoggerImpl {
    return this.child({});
  }
}

class LazyTransport implements Transport {
  #target?: Transport;
  private readonly create: () => Transport;

  constructor(create: () => Transport) {
    this.create = create;
  }

  write(
    level: LogLevel,
    message: string | undefined,
    meta: Record<string, unknown>,
  ): void {
    this.#target ??= this.create();
    this.#target.write(level, message, meta);
  }

  async flush(): Promise<void> {
    await this.#target?.flush?.();
  }
}

class LoggerFactoryImpl implements LoggerFactory {
  readonly #transports = new Map<LoggerService, LazyTransport>();
  readonly #roots = new Map<LoggerService, LoggerImpl>();
  #shutdown = false;

  create(service: LoggerService, context: LogContext = {}): LoggerImpl {
    service = knownServices.has(service) ? service : 'api';
    const bindings = legacyBindings(context);
    if (Object.keys(bindings).length === 0) {
      const cached = this.#roots.get(service);
      if (cached) return cached;
      const root = new LoggerImpl(
        this.#transportFor(service),
        {},
        this.#minLevel(),
        service,
      );
      this.#roots.set(service, root);
      return root;
    }
    return new LoggerImpl(
      this.#transportFor(service),
      bindings,
      this.#minLevel(),
      service,
    );
  }

  async shutdown(): Promise<void> {
    if (this.#shutdown) return;
    this.#shutdown = true;
    await Promise.allSettled(
      [...this.#transports.values()].map((transport) => transport.flush()),
    );
  }

  #minLevel(): LogLevel {
    return env.NODE_ENV === 'production' ? 'info' : 'debug';
  }

  #transportFor(service: LoggerService): LazyTransport {
    const existing = this.#transports.get(service);
    if (existing) return existing;
    const transport = new LazyTransport(() =>
      createApplicationTransport(env.NODE_ENV === 'production'),
    );
    this.#transports.set(service, transport);
    return transport;
  }
}

export function createLoggerFactory(): LoggerFactory {
  return new LoggerFactoryImpl();
}

export const loggerFactory = createLoggerFactory();

export const apiLogger = loggerFactory.create('api');
export const workerLogger = loggerFactory.create('worker');
export const geminiLogger = loggerFactory.create('gemini');
