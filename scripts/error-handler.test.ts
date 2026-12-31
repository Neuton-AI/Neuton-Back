import './support/testEnv.js';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { httpClient } from './support/httpClient.js';

/**
 * Regression net for N-3.
 *
 * Every HTTP error returned by the Nest application must use the canonical
 * `{ error: { code, message, diagnosticId } }` envelope with its intended status code and
 * without disclosing internal server messages to unauthenticated callers.
 *
 * These tests drive the real `buildApp` entrypoint so guards, global filters,
 * unknown-route handling, and CORS rejections are exercised end to end.
 */

let app: ReturnType<typeof httpClient>;
const records: Record<string, unknown>[] = [];

before(async () => {
  const logger = new LoggerImpl(
    { write: (_level, _message, meta) => records.push(meta) },
    {},
    'debug',
  );
  app = httpClient(await buildApp({ http: { logger } }));
});

after(async () => {
  await app.close();
});

const responseBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    diagnosticId: z.uuid(),
  }),
});

type AppEnvelope = z.infer<typeof responseBodySchema>['error'];

function assertAppEnvelope(
  response: { statusCode: number; body: string; json: () => unknown },
  expectedStatus: number,
  expectedCode: string,
): AppEnvelope {
  assert.equal(
    response.statusCode,
    expectedStatus,
    `expected ${expectedStatus}, got ${response.statusCode}: ${response.body}`,
  );

  const payload = responseBodySchema.parse(response.json());

  assert.deepEqual(
    Object.keys(payload),
    ['error'],
    `error body must have exactly one top-level "error" key: ${response.body}`,
  );

  const { error: envelope } = payload;
  assert.equal(
    envelope.code,
    expectedCode,
    `unexpected code in: ${response.body}`,
  );
  assert.ok(envelope.message.length > 0, 'message must not be empty');

  return envelope;
}

test('401 from a route guard keeps its status and uses the app envelope', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/v1/receipts' });

  assertAppEnvelope(response, 401, 'UNAUTHORIZED');
});

test('every guarded route surfaces the canonical error envelope', async () => {
  for (const url of [
    '/api/v1/session',
    '/api/v1/categories',
    '/api/v1/receipts',
    '/api/v1/orders',
    '/api/v1/analytics/dashboard',
  ]) {
    const response = await app.inject({ method: 'GET', url });
    assertAppEnvelope(response, 401, 'UNAUTHORIZED');
  }
});

test('unknown route uses the app 404 envelope', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/does-not-exist',
  });
  assertAppEnvelope(response, 404, 'NOT_FOUND');
});

test('an unexpected CORS error exports only safe diagnostics and a reviewed response', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/receipts',
    headers: {
      origin: 'https://not-an-allowed-origin.example',
      'x-trace-id': 'test-cors-failure',
    },
  });

  assert.equal(response.statusCode, 500, response.body);
  assert.ok(
    !response.body.includes('Origin not allowed by CORS'),
    `internal CORS text leaked: ${response.body}`,
  );

  const envelope = assertAppEnvelope(response, 500, 'INTERNAL_ERROR');
  assert.equal(envelope.message, 'Something went wrong');
  assert.deepEqual(Object.keys(envelope).sort(), [
    'code',
    'diagnosticId',
    'message',
  ]);
  const owned = records.filter(
    (record) => record.diagnosticId === envelope.diagnosticId,
  );
  assert.equal(owned.length, 1);
  const [failure] = owned;
  assert.ok(failure);
  assert.equal(failure.event, 'http_request_completed');
  assert.equal(failure.reason, 'origin_denied');
  assert.equal(failure.trace_id, undefined);
  assert.equal(failure.rootCauseKnown, true);
  assert.equal(typeof failure.fingerprint, 'string');
  assert.ok(Array.isArray(failure.stackFrames));
  assert.ok(
    failure.stackFrames.some(
      (frame: unknown) =>
        typeof frame === 'object' &&
        frame !== null &&
        'file' in frame &&
        frame.file === 'src/http/application.ts',
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(failure),
    /Origin not allowed|not-an-allowed-origin|test-cors-failure|file:\/\//,
  );
});

test('successful routes are unaffected', async () => {
  const response = await app.inject({ method: 'GET', url: '/health' });

  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { ok: true, service: 'neuton-api' });
});
