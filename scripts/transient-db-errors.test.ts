import './support/testEnv.js';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { z } from 'zod';
import { AppModule } from '../src/app.js';
import {
  getSafeErrorDiagnostics,
  isTransientDatabaseError,
  RETRY_AFTER_SECONDS,
  SERVICE_UNAVAILABLE_CODE,
  SERVICE_UNAVAILABLE_MESSAGE,
} from '../src/lib/dbErrors.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { SessionService } from '../src/modules/identity/session.service.js';
import { FakeDb } from './support/fakeDb.js';
import { httpClient, testApplication } from './support/httpClient.js';
import { probeApplication } from './support/probeApp.js';
import { testDatabase } from './support/testDatabase.js';

const errorBodySchema = z.strictObject({
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
    traceId: z.string(),
  }),
});

/**
 * N-110: transient DB failures (database cold start, dropped connection, server
 * starting up) must answer 503 + `Retry-After` with a `traceId`, not a generic
 * 500. The detector runs over real driver error shapes, the HTTP behaviour is
 * asserted through the real `buildApp`, and the log capture is verified against
 * the actual `registerErrorHandler` with a recording logger.
 */

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

test('classifies socket connect codes as transient', () => {
  for (const code of [
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'EPIPE',
  ]) {
    assert.equal(
      isTransientDatabaseError({ code }),
      true,
      `expected ${code} to be transient`,
    );
  }
});

test('classifies postgres.js connection codes as transient', () => {
  for (const code of [
    'CONNECT_TIMEOUT',
    'CONNECTION_CLOSED',
    'CONNECTION_DESTROYED',
  ]) {
    assert.equal(
      isTransientDatabaseError({ code }),
      true,
      `expected ${code} to be transient`,
    );
  }
});

test('classifies SQLSTATE server-not-ready codes as transient', () => {
  for (const code of [
    '57P03',
    '57P01',
    '57P02',
    '53300',
    '53400',
    '08006',
    '08003',
    '08P01',
  ]) {
    assert.equal(
      isTransientDatabaseError({ code }),
      true,
      `expected ${code} to be transient`,
    );
  }
});

test('walks the cause chain like drizzle wrapping', () => {
  const wrapped = new Error('transaction failed', {
    cause: new Error('query failed', { cause: { code: 'ECONNREFUSED' } }),
  });
  assert.equal(isTransientDatabaseError(wrapped), true);
});

test('accepts the message-only shapes some paths expose', () => {
  assert.equal(
    isTransientDatabaseError(
      new Error('FATAL: the database system is starting up'),
    ),
    true,
  );
  assert.equal(
    isTransientDatabaseError(new Error('Connection terminated unexpectedly')),
    true,
  );
  assert.equal(
    isTransientDatabaseError('connect ETIMEDOUT 1.2.3.4:5432'),
    true,
  );
});

test('rejects permanent and unrelated failures', () => {
  assert.equal(isTransientDatabaseError(new Error('boom')), false);
  assert.equal(
    isTransientDatabaseError(new Error('Recipe insert returned no row')),
    false,
  );
  assert.equal(
    isTransientDatabaseError({ code: '23503' }),
    false,
    'FK violation is not transient',
  );
  assert.equal(
    isTransientDatabaseError({ code: 'P2025' }),
    false,
    'prisma not-found is not transient',
  );
  assert.equal(
    isTransientDatabaseError({ code: '22P02' }),
    false,
    'invalid text representation is not transient',
  );
  assert.equal(
    isTransientDatabaseError({ statusCode: 500, message: 'upstream' }),
    false,
  );
  assert.equal(isTransientDatabaseError(null), false);
});

// ---------------------------------------------------------------------------
// HTTP behaviour through the real app
// ---------------------------------------------------------------------------

let app: Awaited<ReturnType<typeof probeApplication>>;

before(async () => {
  app = await probeApplication();
});

after(async () => {
  await app.close();
});

test('a transient DB failure answers 503 with Retry-After and a traceId', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/__/boom/transient',
    headers: { 'x-trace-id': 'n110-test-abc' },
  });

  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.headers['retry-after'], String(RETRY_AFTER_SECONDS));
  assert.equal(response.headers['x-trace-id'], 'n110-test-abc');

  const body = errorBodySchema.parse(response.json());
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error.code, SERVICE_UNAVAILABLE_CODE);
  assert.equal(body.error.message, SERVICE_UNAVAILABLE_MESSAGE);
  assert.equal(
    body.error.traceId,
    'n110-test-abc',
    'x-trace-id must be echoed for correlation',
  );
});

test('a permanent unhandled error still answers 500, but carries a traceId and no Retry-After', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/__/boom/permanent',
    headers: { 'x-trace-id': 'n110-permanent-123' },
  });

  assert.equal(response.statusCode, 500, response.body);
  assert.equal(
    response.headers['retry-after'],
    undefined,
    'no Retry-After on a permanent 500',
  );

  const body = errorBodySchema.parse(response.json());
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.equal(body.error.traceId, 'n110-permanent-123');
});

test('auth 4xx envelopes carry the traceId too', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/analytics/dashboard',
    headers: { 'x-trace-id': 'n110-auth-456' },
  });

  assert.equal(response.statusCode, 401, response.body);
  const body = errorBodySchema.parse(response.json());
  assert.equal(body.error.code, 'UNAUTHORIZED');
  assert.equal(body.error.traceId, 'n110-auth-456');
});

// ---------------------------------------------------------------------------
// Log capture (traceId + full stack)
// ---------------------------------------------------------------------------

test('transient failures retain safe stack frames and correlation without private messages', async () => {
  const lines: Array<Record<string, unknown>> = [];
  const log = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        lines.push(meta);
      },
    },
    {},
    'debug',
  );
  const probe = await probeApplication(log);
  try {
    const response = await probe.inject({
      method: 'GET',
      url: '/__/boom/transient',
      headers: { 'x-trace-id': 'n110-log-trace-999' },
    });
    assert.equal(response.statusCode, 503);
    const line = lines.find((row) => row.event === 'http_request_failed');
    assert.ok(line);
    assert.equal(line.traceId, 'n110-log-trace-999');
    assert.ok(Array.isArray(line.stackFrames) && line.stackFrames.length > 0);
    assert.equal(line.errorCode, SERVICE_UNAVAILABLE_CODE);
    assert.equal(JSON.stringify(lines).includes('private-password'), false);
    assert.equal(response.body.includes('private-password'), false);
  } finally {
    await probe.close();
  }
});

test('logs the SQLSTATE of a failed query without exposing database details', async () => {
  const lines: Array<Record<string, unknown>> = [];
  const log = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        lines.push(meta);
      },
    },
    {},
    'debug',
  );
  const probe = await probeApplication(log);
  try {
    const response = await probe.inject({
      method: 'GET',
      url: '/__/boom/permanent',
    });
    assert.equal(response.statusCode, 500);
    assert.equal(
      lines.find((row) => row.event === 'http_request_failed')?.sqlState,
      '42703',
    );
    assert.doesNotMatch(JSON.stringify(lines), /private-column/);
    assert.doesNotMatch(response.body, /42703|private-column/);
  } finally {
    await probe.close();
  }
});

test('session store failures log safe database diagnostics with the response trace ID', async () => {
  const lines: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        lines.push(meta);
      },
    },
    {},
    'debug',
  );
  const db = new FakeDb();
  const sessions = new SessionService(testDatabase(db));
  const api = httpClient(
    await testApplication(AppModule, [[SessionService, sessions]], { logger }),
  );
  try {
    for (const [driverCode, expectedCode, expectedSqlState] of [
      ['CONNECT_TIMEOUT', 'CONNECT_TIMEOUT', undefined],
      ['53300', '53300', '53300'],
      ['PRIVATE_DRIVER_FIELD', undefined, undefined],
    ] as const) {
      const secret = 'a'.repeat(43);
      const driverError = Object.assign(new Error('private driver message'), {
        code: driverCode,
      });
      db.failOn(
        'select',
        'userSessions',
        new Error('private SQL and parameters', { cause: driverError }),
      );
      const traceId = `session-store-${lines.length}`;
      const response = await api.inject({
        method: 'GET',
        url: '/api/v1/session',
        headers: {
          cookie: `__Host-neuton-session=${secret}`,
          'x-trace-id': traceId,
        },
      });

      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['x-trace-id'], traceId);
      assert.deepEqual(response.json(), {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session store unavailable',
          traceId,
        },
      });
      const failures = lines.filter(
        (line) =>
          line.event === 'http_request_failed' && line.traceId === traceId,
      );
      assert.equal(failures.length, 1);
      const [failure] = failures;
      assert.ok(failure);
      assert.equal(failure.databaseErrorCode, expectedCode);
      assert.equal(failure.sqlState, expectedSqlState);
      assert.ok(
        typeof failure.sessionStoreDurationMs === 'number' &&
          failure.sessionStoreDurationMs >= 0,
      );
      assert.doesNotMatch(
        JSON.stringify(failure),
        /private driver message|private SQL|PRIVATE_DRIVER_FIELD|a{43}/,
      );
    }
  } finally {
    await api.close();
  }
});

test('getSafeErrorDiagnostics extracts Postgres schema metadata and stack frames without leaking messages', () => {
  const pgError = Object.assign(
    new Error('insert into recipe_ingredients failed with secret-user-value'),
    {
      code: '42703',
      table_name: 'recipe_ingredients',
      column_name: 'extracted_name',
      constraint_name: 'recipe_ingredients_conversion_mode_check',
      routine: 'errorMissingColumn',
    },
  );
  const wrapped = new Error('drizzle wrapper secret-param', { cause: pgError });

  const diagnostics = getSafeErrorDiagnostics(wrapped);
  assert.equal(diagnostics.errorType, 'Error');
  assert.equal(diagnostics.sqlState, '42703');
  assert.equal(diagnostics.databaseErrorCode, '42703');
  assert.equal(diagnostics.pgTable, 'recipe_ingredients');
  assert.equal(diagnostics.pgColumn, 'extracted_name');
  assert.equal(
    diagnostics.pgConstraint,
    'recipe_ingredients_conversion_mode_check',
  );
  assert.equal(diagnostics.pgRoutine, 'errorMissingColumn');
  assert.ok(
    Array.isArray(diagnostics.stackFrames) &&
      diagnostics.stackFrames.length > 0,
  );
  assert.doesNotMatch(
    JSON.stringify(diagnostics),
    /secret-user-value|secret-param/,
  );

  const unsafe = getSafeErrorDiagnostics(
    Object.assign(new Error('boom'), {
      code: 'ARBITRARY_SECRET',
      table_name: 'not a valid identifier; drop table',
    }),
  );
  assert.equal(unsafe.sqlState, undefined);
  assert.equal(unsafe.databaseErrorCode, undefined);
  assert.equal(unsafe.pgTable, undefined);
});
