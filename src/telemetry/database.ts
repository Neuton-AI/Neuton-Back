import { readFileSync } from 'node:fs';
import {
  type Attributes,
  context,
  metrics,
  type Span,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import { DatabaseError as PgError } from 'pg';
import type { Sql } from 'postgres';
import { z } from 'zod';
import { captureTransactionCommand } from './transaction.js';

type Outcome = 'success' | 'error';
type DriverQuery = {
  executed: boolean;
  canceller: unknown;
  options: { simple?: boolean };
  strings: readonly string[];
  cursorFn?: unknown;
  resolve: (this: DriverQuery, value: unknown) => void;
  reject: (this: DriverQuery, error: unknown) => void;
};
type QueryHandle = (this: DriverQuery) => Promise<void>;
type AttachCursorCallbacks = () => void;

const pinnedPostgresVersion = '3.4.9';
const patchMarker = Symbol.for('neuton.postgres.query.handle');
const queryHandle = z.custom<QueryHandle>(
  (value) => typeof value === 'function',
);
const applicationQueryProbe = z.custom<DriverQuery>(
  (value) =>
    value instanceof Promise &&
    'executed' in value &&
    typeof value.executed === 'boolean' &&
    !value.executed &&
    'canceller' in value &&
    typeof value.canceller === 'function' &&
    'handler' in value &&
    typeof value.handler === 'function' &&
    Object.hasOwn(value.handler, 'debug') &&
    'resolve' in value &&
    typeof value.resolve === 'function' &&
    'reject' in value &&
    typeof value.reject === 'function' &&
    'strings' in value &&
    Array.isArray(value.strings) &&
    'options' in value &&
    typeof value.options === 'object' &&
    value.options !== null,
);

const statements = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'WITH',
  'VALUES',
  'COPY',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE',
  'SET',
  'SHOW',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'CALL',
  'DO',
  'EXPLAIN',
]);
const writes = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
const sqlStates = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '0A000',
  '21000',
  '22001',
  '22003',
  '22004',
  '22007',
  '22008',
  '22012',
  '22021',
  '22023',
  '22P02',
  '23000',
  '23502',
  '23503',
  '23505',
  '23514',
  '23P01',
  '25000',
  '25P01',
  '25P02',
  '28000',
  '28P01',
  '3D000',
  '40001',
  '40P01',
  '42501',
  '42601',
  '42703',
  '42704',
  '42710',
  '42804',
  '42883',
  '42P01',
  '42P07',
  '53000',
  '53100',
  '53200',
  '53300',
  '53400',
  '55000',
  '55P03',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '58000',
  'P0001',
  'XX000',
]);

function safeSqlState(code: string | undefined): Attributes {
  if (code && sqlStates.has(code)) return { 'db.response.status_code': code };
  return {};
}

function isolateTelemetry<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

function sampledClientSpan(
  name: string,
  attributes: () => Attributes,
): Span | undefined {
  const parent = context.active();
  const spanContext = trace.getSpanContext(parent);
  if (
    spanContext &&
    trace.isSpanContextValid(spanContext) &&
    (spanContext.traceFlags & TraceFlags.SAMPLED) !== 0
  ) {
    return trace
      .getTracer('neuton.database')
      .startSpan(
        name,
        { kind: SpanKind.CLIENT, attributes: attributes() },
        parent,
      );
  }
  return undefined;
}

function startObservation(
  source: 'postgres.js' | 'pg-listener',
  operation: 'query' | 'connect' | 'subscribe',
  details?: () => Attributes,
) {
  const started = performance.now();
  const attributes = {
    'db.system.name': 'postgresql',
    'neuton.database.source': source,
    'neuton.database.operation': operation,
  };
  const span = isolateTelemetry(() =>
    sampledClientSpan(`postgres.${operation}`, () => ({
      ...attributes,
      ...details?.(),
    })),
  );
  const metricPrefix = source === 'postgres.js' ? 'query' : 'listener';
  return (outcome: Outcome, resultAttributes: () => Attributes) => {
    const duration = (performance.now() - started) / 1_000;
    const outcomeAttributes = { ...attributes, 'neuton.outcome': outcome };
    isolateTelemetry(() => {
      const meter = metrics.getMeter('neuton.database');
      meter
        .createCounter(`neuton.database.${metricPrefix}.operations`, {
          unit: '{operation}',
        })
        .add(1, outcomeAttributes);
      meter
        .createHistogram(`neuton.database.${metricPrefix}.duration`, {
          unit: 's',
          description: 'Client-side time from dispatch to settlement',
        })
        .record(duration, outcomeAttributes);
    });
    if (!span) return;
    isolateTelemetry(() => {
      try {
        span.setAttributes({ ...outcomeAttributes, ...resultAttributes() });
        span.setStatus({
          code:
            outcome === 'success' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        });
      } finally {
        span.end();
      }
    });
  };
}

const identifier = '(?:"[a-z_][a-z_0-9]*"|[a-z_][a-z_0-9]*)';
const column = `(?:${identifier}\\.)?(?:${identifier}|\\*)`;
const simpleTablePrefix = new RegExp(
  `^(?:insert\\s+into|update|delete\\s+from|merge\\s+into|select\\s+${column}(?:\\s*,\\s*${column})*\\s+from)` +
    `\\s+(?:(?:public|"public")\\s*\\.\\s*)?(${identifier})(?=$|[\\s(;])`,
  'i',
);

function statementType(prefix: string) {
  const keyword = /^[a-z]+\b/i.exec(prefix)?.[0]?.toUpperCase();
  if (keyword === 'ROLLBACK') {
    const [, modifier, next] = prefix.toUpperCase().split(/\s+/, 3);
    if (
      modifier === 'TO' ||
      ((modifier === 'WORK' || modifier === 'TRANSACTION') && next === 'TO')
    ) {
      return 'ROLLBACK_TO';
    }
  }
  return keyword && statements.has(keyword) ? keyword : 'OTHER';
}

function describeQuery(query: DriverQuery, tables: ReadonlySet<string>) {
  const first = query.strings[0] ?? '';
  const prefix = first.slice(0, 2_048).trimStart();
  const single =
    !query.options.simple ||
    (query.strings.length === 1 &&
      !first.trimEnd().replace(/;$/, '').includes(';'));
  const token =
    single && first.length <= 2_048
      ? simpleTablePrefix.exec(prefix)?.[1]
      : undefined;
  const table = token?.startsWith('"')
    ? token.slice(1, -1)
    : token?.toLowerCase();
  const attributes: Attributes = { 'db.operation.name': statementType(prefix) };
  if (table && tables.has(table)) attributes['db.collection.name'] = table;
  return { single, attributes };
}

function resultMetadata(value: unknown, single: boolean): Attributes {
  if (
    !single ||
    !Array.isArray(value) ||
    !('command' in value) ||
    !('count' in value)
  ) {
    return {};
  }
  const { command, count } = value;
  if (typeof command !== 'string' || !statements.has(command)) return {};
  const attributes: Attributes = { 'neuton.database.command_tag': command };
  if (
    writes.has(command) &&
    typeof count === 'number' &&
    Number.isSafeInteger(count) &&
    count >= 0
  ) {
    attributes['neuton.database.rows_affected'] = count;
  }
  return attributes;
}

function observeQuery(
  query: DriverQuery,
  sql: Sql,
  tables: ReadonlySet<string>,
  cursors: WeakMap<DriverQuery, AttachCursorCallbacks>,
) {
  const first = query.strings[0];
  const command =
    first && first.length <= 16 ? first.trim().toUpperCase() : undefined;
  const captureSettlement = captureTransactionCommand(
    query.strings.length === 1 ? command : undefined,
  );
  let single = false;
  const finish = startObservation('postgres.js', 'query', () => {
    const description = describeQuery(query, tables);
    single = description.single;
    return description.attributes;
  });
  let settled = false;
  const settle = (outcome: Outcome, fields: () => Attributes) => {
    if (settled) return;
    settled = true;
    cursors.delete(query);
    finish(outcome, fields);
  };

  let wrappedResolve: DriverQuery['resolve'] | undefined;
  let wrappedReject: DriverQuery['reject'] | undefined;
  const attach = () => {
    if (query.resolve !== wrappedResolve) {
      const resolve = query.resolve;
      wrappedResolve = function (this: DriverQuery, value) {
        resolve.call(this, value);
        if (captureSettlement) {
          if (
            Array.isArray(value) &&
            'command' in value &&
            typeof value.command === 'string'
          ) {
            captureSettlement(value.command);
          }
        }
        settle('success', () => resultMetadata(value, single));
      };
      query.resolve = wrappedResolve;
    }
    if (query.reject !== wrappedReject) {
      const reject = query.reject;
      wrappedReject = function (this: DriverQuery, error) {
        reject.call(this, error);
        if (
          captureSettlement &&
          error instanceof sql.PostgresError &&
          sqlStates.has(error.code)
        ) {
          captureSettlement(undefined, error.code);
        }
        settle('error', () =>
          error instanceof sql.PostgresError ? safeSqlState(error.code) : {},
        );
      };
      query.reject = wrappedReject;
    }
  };
  attach();
  if (query.cursorFn) cursors.set(query, attach);
}

export function instrumentPostgres(
  sql: Sql,
  tables: ReadonlySet<string>,
): void {
  isolateTelemetry(() => {
    const manifestUrl = new URL(
      '../package.json',
      import.meta.resolve('postgres'),
    );
    const manifest: unknown = JSON.parse(readFileSync(manifestUrl, 'utf8'));
    if (
      typeof manifest !== 'object' ||
      !manifest ||
      !('version' in manifest) ||
      manifest.version !== pinnedPostgresVersion
    ) {
      return;
    }

    const probe = applicationQueryProbe.parse(sql.unsafe(''));
    const prototype: unknown = Object.getPrototypeOf(probe);
    if (
      !prototype ||
      typeof prototype !== 'object' ||
      !('handle' in prototype)
    ) {
      return;
    }
    const original = queryHandle.parse(prototype.handle);
    if (Object.hasOwn(original, patchMarker)) return;

    const poolCanceller = probe.canceller;
    const cursorCallbacks = new WeakMap<DriverQuery, AttachCursorCallbacks>();
    function handle(this: DriverQuery) {
      if (!this.executed && this.canceller === poolCanceller) {
        isolateTelemetry(() => {
          observeQuery(this, sql, tables, cursorCallbacks);
        });
      } else if (this.cursorFn) {
        isolateTelemetry(() => {
          cursorCallbacks.get(this)?.();
        });
      }
      return original.call(this);
    }
    Object.defineProperty(handle, patchMarker, { value: true });
    prototype.handle = handle;
  });
}

export async function observePostgresListener(
  operation: 'connect' | 'subscribe',
  run: () => Promise<void>,
): Promise<void> {
  const finish = startObservation('pg-listener', operation);
  try {
    await run();
  } catch (error) {
    finish('error', () =>
      error instanceof PgError ? safeSqlState(error.code) : {},
    );
    throw error;
  }
  finish('success', () => ({}));
}

export function recordPostgresListenerState(
  state: 'ready' | 'lost' | 'recovered',
): void {
  isolateTelemetry(() => {
    metrics
      .getMeter('neuton.database')
      .createCounter('neuton.database.listener.transitions', {
        unit: '{transition}',
      })
      .add(1, {
        'neuton.database.source': 'pg-listener',
        'neuton.database.state': state,
      });
  });
}
