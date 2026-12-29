import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { request as streamRequest } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import type { RawBodyRequest } from '@nestjs/common';
import { Controller, Get, Module, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApplication } from '../src/http/application.js';
import { conflict } from '../src/lib/errors.js';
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
  @Get('/failure') failure() {
    throw new Error('private database password');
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
      assert.ok(readTestResponseField(large.body, 'error', 'traceId'));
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
    assert.equal(health.headers['x-trace-id'], 'test-trace');
    assert.match(
      health.headers['content-security-policy'] ?? '',
      /default-src 'none'/,
    );
    for (const [path, status, code] of [
      ['/validation', 400, 'VALIDATION_ERROR'],
      ['/conflict', 409, 'CONFLICT'],
      ['/failure', 500, 'INTERNAL_ERROR'],
      ['/missing', 404, 'NOT_FOUND'],
    ] as const) {
      const response = await request(server)
        .get(path)
        .set('x-trace-id', 'error-trace');
      assert.equal(response.status, status);
      assert.equal(readTestResponseField(response.body, 'error', 'code'), code);
      assert.equal(
        readTestResponseField(response.body, 'error', 'traceId'),
        'error-trace',
      );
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
    assert.ok(readTestResponseField(malformed.body, 'error', 'traceId'));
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
    assert.match(
      cors.headers['access-control-expose-headers'] ?? '',
      /X-Trace-Id/i,
    );
    assert.ok(
      events.some(
        (e) =>
          e.event === 'http_request_completed' &&
          e.traceId === 'error-trace' &&
          e.statusCode === 500,
      ),
    );
    assert.ok(
      events.every(
        (e) => typeof e.durationMs === 'number' && e.entryPoint === 'http',
      ),
    );
  } finally {
    await app.close();
  }
});

test('Nest HTTP rate limiting uses the public error envelope', async () => {
  const app = await createHttpApplication(ProbeModule, {
    origins: [],
    bodyLimit: 128,
    rateLimit: { max: 1, windowMs: 60_000 },
  });
  try {
    await request(app.getHttpServer()).get('/health').expect(200);
    const limited = await request(app.getHttpServer()).get('/health');
    assert.equal(limited.status, 429);
    assert.equal(
      readTestResponseField(limited.body, 'error', 'code'),
      'RATE_LIMIT_EXCEEDED',
    );
    assert.ok(readTestResponseField(limited.body, 'error', 'traceId'));
    assert.ok(limited.headers['retry-after']);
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
    await request(server)
      .get('/failure')
      .set('X-Forwarded-For', '192.0.2.3')
      .set('X-Trace-Id', 'diagnostic')
      .expect(500);
    const failure = lines.find((line) => line.event === 'http_request_failed');
    assert.equal(failure?.traceId, 'diagnostic');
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
    const trace = await request(app.getHttpServer())
      .get('/health')
      .set('X-Trace-Id', 'invalid trace');
    assert.match(trace.headers['x-trace-id'] ?? '', /^[0-9a-f-]{36}$/);
  } finally {
    await app.close();
  }
});
