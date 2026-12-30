import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  type Server,
  ServerResponse,
  request as streamRequest,
} from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import type { RawBodyRequest } from '@nestjs/common';
import { Controller, Get, Module, Post, Req, Res } from '@nestjs/common';
import { context, propagation } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { Request, Response } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApplication } from '../src/http/application.js';
import { conflict, notFound } from '../src/lib/errors.js';
import { LoggerImpl } from '../src/lib/logger/index.js';

@Controller()
class ProbeController {
  @Post([
    '/api/v1/auth/signup',
    '/api/v1/auth/signin',
    '/api/v1/profile/password',
  ])
  credential(@Req() req: Request) {
    const body = z.object({ value: z.string() }).parse(req.body);
    return { size: body.value.length };
  }
  @Get('/health') health() {
    return { ok: true, service: 'neuton-api' };
  }
  @Get('/validation') validation() {
    return z.string().parse(42);
  }
  @Get('/conflict') conflict() {
    throw conflict('Already applied');
  }
  @Get(['/failure', '/api/v1/auth/csrf', '/api/v1/uploads/download-url'])
  failure() {
    throw new Error('private database password');
  }
  @Get('/api/v1/orders/:id') missingOrder() {
    throw notFound();
  }
  @Get('/api/v1/sync/events') stream(@Res() response: Response) {
    response.flushHeaders();
  }
  @Get('/database') database() {
    throw Object.assign(new Error('private connection'), {
      code: 'ECONNRESET',
    });
  }
  @Post('/raw') raw(@Req() req: RawBodyRequest<Request>) {
    const parsed: unknown = req.body;
    return { raw: req.rawBody?.toString('utf8'), parsed };
  }
}
@Module({ controllers: [ProbeController] })
class ProbeModule {
  readonly marker = true;
}

const errorReference = z.uuid();

function diagnosticId(body: unknown) {
  assert.equal(readTestResponseField(body, 'error', 'traceId'), undefined);
  return errorReference.parse(
    readTestResponseField(body, 'error', 'diagnosticId'),
  );
}

test('credential requests cap streamed bodies and reject compressed JSON', async () => {
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 100_000,
    rateLimit: { max: 100, windowMs: 60_000 },
  });
  try {
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer();
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    const postStream = (
      path: string,
      body: string | Buffer,
      headers: Record<string, string>,
    ) =>
      new Promise<{ status: number | undefined; body: string }>(
        (resolve, reject) => {
          const req = streamRequest(
            { hostname: '127.0.0.1', port, path, method: 'POST', headers },
            (res) => {
              res.setEncoding('utf8');
              let responseBody = '';
              res.on('data', (chunk: string) => {
                responseBody += chunk;
              });
              res.on('end', () => {
                resolve({ status: res.statusCode, body: responseBody });
              });
              res.on('error', reject);
            },
          );
          req.on('error', reject);
          req.write(body.slice(0, 16));
          req.end(body.slice(16));
        },
      );
    const exact = JSON.stringify({
      value: 'a'.repeat(32_768 - '{"value":""}'.length),
    });
    assert.equal(Buffer.byteLength(exact), 32_768);
    for (const path of [
      '/api/v1/auth/signup',
      '/api/v1/auth/signin',
      '/api/v1/profile/password',
    ]) {
      await request(server).post(path).type('json').send(exact).expect(201);
      const large = await request(server)
        .post(path)
        .type('json')
        .send(`${exact}!`)
        .expect(413);
      assert.equal(
        readTestResponseField(large.body, 'error', 'code'),
        'PAYLOAD_TOO_LARGE',
      );
      diagnosticId(large.body);
      const streamed = await postStream(path, `${exact}!`, {
        'Content-Type': 'application/json',
      });
      assert.equal(streamed.status, 413);
      assert.equal(
        readTestResponseField(JSON.parse(streamed.body), 'error', 'code'),
        'PAYLOAD_TOO_LARGE',
      );
    }
    await request(server)
      .post('/API/v1/auth/signin/?probe=1')
      .type('json')
      .send(`${exact}!`)
      .expect(413);
    await request(server)
      .post('/api/v1/auth/signin')
      .type('form')
      .send('value=wrong-type')
      .expect(415);
    await request(server)
      .post('/api/v1/auth/signin')
      .type('form')
      .send(`value=${'a'.repeat(32_768)}`)
      .expect(413);
    const path = '/api/v1/auth/signin';
    const compressed = gzipSync('{"value":"a"}');
    const gzipHeaders = {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    };
    assert.equal((await postStream(path, compressed, gzipHeaders)).status, 415);
    const gzipHeader = Buffer.from(compressed.subarray(0, 10));
    gzipHeader[3] = 8;
    const oversizedGzip = Buffer.concat([
      gzipHeader,
      Buffer.alloc(32_768, 'a'),
      Buffer.from([0]),
      compressed.subarray(10),
    ]);
    assert.equal(
      (await postStream(path, oversizedGzip, gzipHeaders)).status,
      413,
    );
    assert.equal(
      (
        await postStream(path, oversizedGzip, {
          ...gzipHeaders,
          'Content-Length': String(oversizedGzip.length),
        })
      ).status,
      413,
    );
    assert.equal(
      (
        await postStream(path, `${exact}!`, {
          'Content-Type': 'application/json; charset=latin1',
        })
      ).status,
      413,
    );
    await request(server)
      .post('/raw')
      .type('json')
      .send(`${exact} `)
      .expect(201);
  } finally {
    await app.close();
  }
});

test('Nest HTTP foundation preserves errors, correlation, security and raw webhook bytes', async () => {
  const events: Record<string, unknown>[] = [];
  const app = await createHttpApplication(ProbeModule, {
    origins: ['https://neuton.test'],
    bodyLimit: 128,
    rateLimit: { max: 100, windowMs: 60_000 },
    observe: (event) => events.push(event),
  });
  try {
    const server = app.getHttpServer();
    const health = await request(server)
      .get('/health')
      .set('x-trace-id', 'test-trace');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { ok: true, service: 'neuton-api' });
    assert.equal(health.headers['x-trace-id'], undefined);
    assert.match(
      health.headers['content-security-policy'] ?? '',
      /default-src 'none'/,
    );
    for (const [path, status, code, reason, route] of [
      ['/validation', 400, 'VALIDATION_ERROR', 'invalid_input', 'unmatched'],
      ['/conflict', 409, 'CONFLICT', 'conflict', 'unmatched'],
      ['/failure', 500, 'INTERNAL_ERROR', 'unexpected_error', 'unmatched'],
      [
        '/private-miss?secret=secret-value',
        404,
        'NOT_FOUND',
        'route_not_found',
        'unmatched',
      ],
      [
        '/api/v1/orders/private-order',
        404,
        'NOT_FOUND',
        'resource_not_found',
        '/api/v1/orders/:id',
      ],
    ] as const) {
      const response = await request(server)
        .get(path)
        .set('x-trace-id', 'error-trace');
      assert.equal(response.status, status);
      assert.equal(readTestResponseField(response.body, 'error', 'code'), code);
      assert.equal(response.headers['x-trace-id'], undefined);
      const id = diagnosticId(response.body);
      const owned = events.filter((event) => event.diagnosticId === id);
      assert.equal(owned.length, 1);
      const [completion] = owned;
      assert.ok(completion);
      assert.equal(completion.statusCode, status);
      assert.equal(completion.reason, reason);
      assert.equal(completion.route, route);
      assert.ok(!JSON.stringify(response.body).includes('password'));
    }
    const raw = '{ "amount": 12.50 }';
    const webhook = await request(server)
      .post('/raw')
      .set('Content-Type', 'application/json')
      .send(raw);
    assert.equal(webhook.status, 201);
    assert.deepEqual(webhook.body, { raw, parsed: { amount: 12.5 } });
    const malformed = await request(server)
      .post('/raw')
      .set('Content-Type', 'application/json')
      .send('{invalid');
    assert.equal(malformed.status, 400);
    diagnosticId(malformed.body);
    const large = await request(server)
      .post('/raw')
      .send({ value: 'x'.repeat(256) });
    assert.equal(large.status, 413);
    const cors = await request(server)
      .options('/health')
      .set('Origin', 'https://neuton.test')
      .set('Access-Control-Request-Method', 'GET');
    assert.equal(
      cors.headers['access-control-allow-origin'],
      'https://neuton.test',
    );
    assert.equal(cors.headers['access-control-expose-headers'], 'Retry-After');
    assert.equal(events.length, 8);
    assert.ok(
      events.every(({ route }) => route !== '/health' && route !== 'preflight'),
    );
    assert.ok(
      events.every(
        (event) =>
          event.event === 'http_request_completed' &&
          event.operation === 'http.request' &&
          typeof event.durationMs === 'number' &&
          event.entryPoint === 'http',
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(events),
      /private-miss|secret-value|private-order|error-trace/,
    );
  } finally {
    await app.close();
  }
});

test('Nest HTTP rate limiting uses the public error envelope', async () => {
  const lines: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, meta) => lines.push(meta) },
    {},
    'debug',
  );
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 1, windowMs: 60_000 },
    logger,
  });
  try {
    await request(app.getHttpServer()).get('/health').expect(200);
    const limited = await request(app.getHttpServer()).get('/health');
    assert.equal(limited.status, 429);
    assert.equal(
      readTestResponseField(limited.body, 'error', 'code'),
      'RATE_LIMIT_EXCEEDED',
    );
    const id = diagnosticId(limited.body);
    assert.ok(limited.headers['retry-after']);
    assert.equal(limited.headers['x-trace-id'], undefined);
    assert.match(
      limited.headers['content-security-policy'] ?? '',
      /default-src 'none'/,
    );
    const completions = lines.filter((line) => line.diagnosticId === id);
    assert.equal(completions.length, 1);
    const [completion] = completions;
    assert.ok(completion);
    assert.equal(completion.outcome, 'rejected');
    assert.equal(completion.reason, 'rate_limited');
    assert.equal(completion.statusCode, 429);
    assert.equal(completion.trace_id, undefined);
  } finally {
    await app.close();
  }
});

test('credential rate limiting returns the diagnostic reference from the matched boundary', async () => {
  const events: Record<string, unknown>[] = [];
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 100, windowMs: 60_000 },
    observe: (event) => events.push(event),
  });
  try {
    await app.listen(0, '127.0.0.1');
    const path = '/api/v1/auth/signup';
    const server = app.getHttpServer();
    for (let count = 0; count < 12; count++) {
      await request(server).post(path).send({ value: 'fixture' }).expect(201);
    }
    const limited = await request(server).post(path).expect(429);
    const id = diagnosticId(limited.body);
    assert.ok(limited.headers['retry-after']);
    assert.equal(limited.headers['cache-control'], 'no-store');
    const owned = events.filter((event) => event.diagnosticId === id);
    assert.equal(owned.length, 1);
    const [completion] = owned;
    assert.ok(completion);
    assert.equal(completion.route, path);
    assert.equal(completion.reason, 'rate_limited');
  } finally {
    await app.close();
  }
});

function nextResponseClose(server: Server) {
  return once(server, 'request').then(([, response]: unknown[]) => {
    assert.ok(response instanceof ServerResponse);
    return once(response, 'close', { signal: AbortSignal.timeout(3_000) });
  });
}

test('finish and close record each request once and retain only committed status', {
  timeout: 10_000,
}, async () => {
  const events: Record<string, unknown>[] = [];
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 100, windowMs: 60_000 },
    observe: (event) => events.push(event),
  });
  try {
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer();
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    await request(server).get('/health').expect(200);
    const closeBeforeHeaders = nextResponseClose(server);
    const upload = streamRequest({
      hostname: '127.0.0.1',
      port,
      path: '/raw?secret=upload-secret',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 100 },
    });
    upload.on('error', (error) => {
      assert.ok('code' in error);
      assert.equal(error.code, 'ECONNRESET');
    });
    const receivedUpload = once(server, 'request');
    upload.write('{');
    await receivedUpload;
    upload.destroy();
    await closeBeforeHeaders;

    const syncRunId = '0e8c9290-b348-4ccf-8ab8-c671655b8996';
    const streaming = nextResponseClose(server);
    const stream = streamRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/v1/sync/events?cursor=private-cursor',
        headers: { 'X-Sync-Run-Id': syncRunId },
      },
      (response) => response.destroy(),
    );
    stream.end();
    await streaming;

    const completions = events.filter(
      ({ event }) => event === 'http_request_completed',
    );
    assert.deepEqual(
      completions.map(({ outcome, reason, statusCode, route, syncRunId }) => ({
        outcome,
        reason,
        statusCode,
        route,
        syncRunId,
      })),
      [
        {
          outcome: 'aborted',
          reason: 'client_disconnected',
          statusCode: undefined,
          route: 'unmatched',
          syncRunId: undefined,
        },
        {
          outcome: 'aborted',
          reason: 'client_disconnected',
          statusCode: 200,
          route: '/api/v1/sync/events',
          syncRunId,
        },
      ],
    );
    assert.equal(new Set(events.map((event) => event.requestId)).size, 2);
    const lifecycle = events.filter(
      ({ event }) => event === 'sync_stream_event',
    );
    assert.equal(lifecycle.length, 1);
    const [streamEnd] = lifecycle;
    assert.ok(streamEnd);
    assert.equal(streamEnd.outcome, 'client_disconnected');
    assert.equal(streamEnd.stage, 'sync.stream.setup');
    assert.equal(streamEnd.requestId, completions[1]?.requestId);
    assert.doesNotMatch(JSON.stringify(events), /upload-secret|private-cursor/);
  } finally {
    await app.close();
  }
});

test('trusted proxies preserve independent client rate limits and failures retain safe diagnostics', async () => {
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
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 1, windowMs: 60_000 },
    trustProxy: ['loopback'],
    logger,
  });
  try {
    const server = app.getHttpServer();
    await request(server)
      .get('/health')
      .set('X-Forwarded-For', '192.0.2.1')
      .expect(200);
    await request(server)
      .get('/health')
      .set('X-Forwarded-For', '192.0.2.2')
      .expect(200);
    await request(server)
      .get('/health')
      .set('X-Forwarded-For', '192.0.2.1')
      .expect(429);
    const response = await request(server)
      .get('/failure')
      .set('X-Forwarded-For', '192.0.2.3')
      .set('X-Trace-Id', 'diagnostic')
      .expect(500);
    const id = diagnosticId(response.body);
    const failure = lines.find((line) => line.diagnosticId === id);
    assert.ok(failure);
    assert.equal(failure.errorType, 'Error');
    assert.equal(failure.stackFrames, undefined);
    assert.equal(failure.rootCauseKnown, true);
    assert.match(String(failure.fingerprint), /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(lines).includes('private database password'));
    const database = await request(server)
      .get('/database')
      .set('X-Forwarded-For', '192.0.2.4');
    assert.equal(database.status, 503);
    assert.ok(database.headers['retry-after']);
  } finally {
    await app.close();
  }
});

test('unsupported body encoding is a client error and denied origins remain generic', async () => {
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 100, windowMs: 60_000 },
  });
  try {
    const encoding = await request(app.getHttpServer())
      .post('/raw')
      .set('Content-Type', 'application/json; charset=unsupported')
      .send('{}');
    assert.equal(encoding.status, 415);
    assert.equal(
      readTestResponseField(encoding.body, 'error', 'code'),
      'UNSUPPORTED_MEDIA_TYPE',
    );
    const denied = await request(app.getHttpServer())
      .get('/health')
      .set('Origin', 'https://untrusted.test');
    assert.equal(denied.status, 500);
    assert.equal(
      readTestResponseField(denied.body, 'error', 'message'),
      'Something went wrong',
    );
    assert.ok(!denied.headers['access-control-allow-origin']);
    diagnosticId(denied.body);
  } finally {
    await app.close();
  }
});

test('W3C ingress keeps one valid parent and applies local sampling', async () => {
  process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT = '1';
  const { initTelemetry } = await import('../src/telemetry/bootstrap.js');
  const spans = new InMemorySpanExporter();
  const telemetry = initTelemetry({
    env: {
      NODE_ENV: 'test',
      TELEMETRY_TRACE_CRITICAL_PERCENT: '100',
      TELEMETRY_TRACE_AUTH_PERCENT: '0',
    },
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  });
  // Exercise the same built-in HTTP hook as startup after this test file's
  // imports have already loaded http.
  createRequire(import.meta.url)('node:http');
  const lines: Record<string, unknown>[] = [];
  const baggage: unknown[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, meta) => lines.push(meta) },
    {},
    'debug',
  );
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 100, windowMs: 60_000 },
    logger,
    observe: () => baggage.push(propagation.getBaggage(context.active())),
  });
  try {
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer();
    const traceId = 'a'.repeat(32);
    const spanId = 'b'.repeat(16);
    const parent = `00-${traceId}-${spanId}-00`;
    const requestFailure = async (path: string, traceparent?: string) => {
      const response = await request(server)
        .get(path)
        .set({
          ...(traceparent && { traceparent }),
          tracestate: 'external=private-state',
          baggage: 'private=private-baggage',
          'x-trace-id': 'legacy-value',
        })
        .expect(500);
      const id = diagnosticId(response.body);
      const owned = lines.filter((line) => line.diagnosticId === id);
      assert.equal(owned.length, 1);
      const [completion] = owned;
      assert.ok(completion);
      return completion;
    };
    const criticalPath = '/api/v1/uploads/download-url';
    const [child, unsampled, ...roots] = await Promise.all([
      requestFailure(criticalPath, parent),
      requestFailure('/api/v1/auth/csrf', `00-${traceId}-${spanId}-01`),
      requestFailure(criticalPath, `ff-${traceId}-${spanId}-01`),
      requestFailure(criticalPath, `00-${traceId}-${'0'.repeat(16)}-01`),
      requestFailure(criticalPath, `00-${'0'.repeat(32)}-${spanId}-01`),
      requestFailure(
        criticalPath,
        `01-${traceId}-${spanId}-01-extra, ${parent}`,
      ),
      requestFailure(criticalPath),
    ]);

    assert.equal(child.trace_id, traceId);
    assert.notEqual(child.span_id, spanId);
    assert.equal(child.trace_flags, '01');
    assert.equal(unsampled.trace_id, traceId);
    assert.equal(unsampled.trace_flags, '00');
    assert.notEqual(child.span_id, unsampled.span_id);
    for (const root of roots) {
      assert.match(String(root.trace_id), /^(?!0{32}$)[0-9a-f]{32}$/);
      assert.notEqual(root.trace_id, traceId);
      assert.equal(root.trace_flags, '01');
    }
    assert.equal(
      new Set(roots.map((root) => root.trace_id)).size,
      roots.length,
    );
    assert.deepEqual(
      baggage,
      Array.from({ length: 7 }, () => undefined),
    );
    const exported = spans.getFinishedSpans();
    assert.equal(exported.length, 6);
    const exportedChild = exported.find(
      (span) => span.spanContext().spanId === child.span_id,
    );
    assert.ok(exportedChild);
    assert.equal(exportedChild.parentSpanContext?.spanId, spanId);
    assert.equal(exportedChild.spanContext().traceState, undefined);
    assert.equal(
      exported.filter((span) => span.parentSpanContext === undefined).length,
      5,
    );
    assert.doesNotMatch(
      JSON.stringify(lines),
      /private-state|private-baggage|legacy-value/,
    );
  } finally {
    await app.close();
    await telemetry.shutdown();
  }
});
