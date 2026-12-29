import './support/testEnv.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify, stripVTControlCharacters } from 'node:util';
import { z } from 'zod';

const runChild = promisify(execFile);
const privateMarker = 'synthetic-private-t06';
const pushPath = '/loki/api/v1/push';
const approvedEvent = 'document_processing_completed';
const requestId = '0410c8ac-0249-4dd1-9253-f079ad82f15c';

const captureSchema = z.object({
  streams: z.array(
    z.object({
      stream: z.object({ service: z.string() }),
      values: z.array(z.tuple([z.string(), z.string()])),
    }),
  ),
});

async function captureDestinations(responseStatus: 204 | 400) {
  const requests: { path?: string; auth?: string; body: string }[] = [];
  const server = createServer((request, response) => {
    request.setEncoding('utf8');
    let body = '';
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({
        path: request.url,
        auth: request.headers.authorization,
        body,
      });
      response.writeHead(responseStatus);
      response.end(
        responseStatus === 400 ? `${privateMarker}-receiver` : undefined,
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { stdout, stderr } = await runChild(
      process.execPath,
      [
        '--enable-source-maps',
        '--import',
        'tsx',
        '--import',
        './scripts/support/testEnv.ts',
        '--eval',
        `
          process.env.GRAFANA_LOG_URL = ${JSON.stringify(`http://127.0.0.1:${address.port}${pushPath}`)};
          process.env.GRAFANA_LOKI_USER = '123456';
          process.env.GRAFANA_LOKI_TOKEN = 'test-write-token';
          process.env.SEND_LOCAL_LOGS = 'true';
          const { apiLogger, loggerFactory } = await import('./src/lib/logger/index.ts');
          const { getSafeErrorDiagnostics } = await import('./src/lib/logger/diagnostics.ts');
          const { badRequest } = await import('./src/lib/errors.ts');
          const marker = ${JSON.stringify(privateMarker)};
          let cause;
          for (let index = 7; index >= 1; index--) {
            cause = Object.assign(new Error(marker + '-nested-' + index, { cause }), {
              code: '4200' + index,
              query: 'SELECT ' + marker + '-sql',
            });
          }
          const error = badRequest(marker + '-unexpected');
          Object.defineProperty(error, 'cause', { value: cause });
          const operation = 'receipt.process';
          const event = {
            event: ${JSON.stringify(approvedEvent)},
            timestamp: '2026-12-29T12:02:10.000Z',
            level: 'error',
            operation,
            kind: 'receipt',
            outcome: 'failure',
            durationMs: 1.5,
            itemCount: 11,
            ...getSafeErrorDiagnostics(error, { operation }),
          };
          apiLogger.event(event, { requestId: ${JSON.stringify(requestId)} });
          apiLogger.event({ ...event, itemCount: 99, rawPayload: marker + '-rejected' });
          let accesses = 0;
          const rejectingAccessor = () => {
            accesses++;
            throw new Error(marker + '-getter');
          };
          apiLogger.event(Object.defineProperty({ ...event, itemCount: 98 }, 'reason', {
            get: rejectingAccessor,
          }));
          const hostile = Object.defineProperty(new Error(marker + '-raw'), 'cause', {
            get: rejectingAccessor,
          });
          apiLogger.child({ service: marker + '-child', attempt: 2 }).warn({
            event: 'storage_cleanup_retry',
            err: hostile,
            requestId: 'upload-' + marker + '-lease',
            sessionId: marker + '-session',
            email: marker + '@example.test',
            get count() { return rejectingAccessor(); },
          }, marker + '-message');
          if (accesses !== 0) throw new Error('Logger evaluated a rejected accessor');
          const deadline = setTimeout(() => {
            throw new Error('Logger flush deadline exceeded');
          }, 20_000);
          try {
            await loggerFactory.shutdown();
          } finally {
            clearTimeout(deadline);
          }
        `,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    return { requests, stdout: stripVTControlCharacters(stdout), stderr };
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

test('the real console and loopback Loki serializers emit the approved event and safe legacy projection', async () => {
  const { requests, stdout, stderr } = await captureDestinations(204);

  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.path, pushPath);
  assert.equal(
    request.auth,
    `Basic ${Buffer.from('123456:test-write-token').toString('base64')}`,
  );

  const payload = captureSchema.parse(JSON.parse(request.body));
  for (const stream of payload.streams)
    assert.equal(stream.stream.service, 'api');
  const entries = payload.streams.flatMap(({ values }) =>
    values.map(([, entry]) =>
      z.record(z.string(), z.unknown()).parse(JSON.parse(entry)),
    ),
  );
  assert.equal(entries.length, 2);
  const approved = entries.find((entry) => entry.event === approvedEvent);
  assert.ok(approved);
  assert.equal(approved.schemaVersion, 1);
  assert.equal(approved.service, 'neuton-api');
  assert.equal(approved.level, 'error');
  assert.equal(approved.requestId, requestId);
  assert.equal(approved.itemCount, 11);
  assert.equal(approved.errorCode, 'INTERNAL_ERROR');
  assert.equal(approved.rootCauseKnown, true);
  assert.equal(approved.omittedCauseCount, 2);
  assert.deepEqual(
    z
      .array(z.object({ sqlState: z.string() }))
      .parse(approved.causes)
      .map(({ sqlState }) => sqlState),
    ['42001', '42002', '42003', '42004', '42007'],
  );
  const frames = z
    .array(z.object({ file: z.string(), line: z.number() }))
    .parse(approved.stackFrames);
  assert.ok(frames.some(({ file }) => file === 'src/lib/errors.ts'));

  const legacy = entries.find(
    (entry) => entry.event === 'storage_cleanup_retry',
  );
  assert.ok(legacy);
  assert.equal(legacy.attempt, 2);
  assert.equal(legacy.rootCauseKnown, false);
  assert.equal(legacy.causeTruncationReason, 'unreadable');

  assert.match(stdout, /document_processing_completed/);
  assert.match(stdout, /itemCount: 11/);
  assert.match(stdout, /omittedCauseCount: 2/);
  assert.match(stdout, /42007/);
  assert.match(stdout, /src\/lib\/errors\.ts/);
  assert.match(stdout, /storage_cleanup_retry/);
  assert.doesNotMatch(stdout, /itemCount: (98|99)/);
  for (const output of [
    stdout,
    stderr,
    request.body,
    JSON.stringify(entries),
  ]) {
    assert.ok(!output.includes(privateMarker));
    assert.doesNotMatch(
      output,
      /test-write-token|sessionId|rawPayload|file:\/\//,
    );
  }
});

test('Loki error responses cannot echo collector content to stderr', async () => {
  const { requests, stdout, stderr } = await captureDestinations(400);
  assert.equal(requests.length, 1);
  assert.match(stdout, /document_processing_completed/);
  assert.ok(!stderr.includes(privateMarker));
  assert.ok(!stderr.includes('test-write-token'));
});
