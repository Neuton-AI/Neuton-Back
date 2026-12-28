import { z } from 'zod';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

const capturedRequest = z.object({
  path: z.string().optional(),
  auth: z.string().optional(),
  body: z.string(),
});

/**
 * Runs the mock Loki HTTP receiver in its own worker thread.
 * `pino`'s `thread-stream` calls `Atomics.wait()` on the main thread during
 * `stream.end()`, which would block an in-process HTTP server from answering
 * the final flush request.
 */
async function startReceiverWorker() {
  const worker = new Worker(
    `
      const { createServer } = require('node:http');
      const { parentPort } = require('node:worker_threads');
      const requests = [];
      const server = createServer(async (request, response) => {
        request.setEncoding('utf8');
        let body = '';
        for await (const chunk of request) body += chunk;
        requests.push({
          path: request.url,
          auth: request.headers.authorization,
          body,
        });
        response.writeHead(204).end();
      });
      server.listen(0, '127.0.0.1', () => {
        parentPort.postMessage({ type: 'ready', port: server.address().port });
      });
      parentPort.on('message', (msg) => {
        if (msg === 'stop') {
          server.closeAllConnections();
          server.close(() => {
            parentPort.postMessage({ type: 'stopped', requests });
          });
        }
      });
    `,
    { eval: true },
  );

  const [ready] = z
    .tuple([z.object({ type: z.literal('ready'), port: z.number() })])
    .parse(await once(worker, 'message'));
  return {
    port: ready.port,
    async stop() {
      worker.postMessage('stop');
      const messages: unknown = await once(worker, 'message');
      await worker.terminate();
      const [stopped] = z
        .tuple([
          z.object({
            type: z.literal('stopped'),
            requests: z.array(capturedRequest),
          }),
        ])
        .parse(messages);
      return stopped.requests;
    },
  };
}

test('ships an API log to Loki with the configured Basic Auth credentials', async () => {
  const receiver = await startReceiverWorker();
  try {
    process.env.GRAFANA_LOG_URL = `http://127.0.0.1:${receiver.port}/loki/api/v1/push`;
    process.env.GRAFANA_LOKI_USER = '123456';
    process.env.GRAFANA_LOKI_TOKEN = 'test-write-token';
    process.env.SEND_LOCAL_LOGS = 'true';

    const { apiLogger, loggerFactory } = await import(
      '../src/lib/logger/index.js'
    );
    apiLogger.info('Loki transport test');
    await loggerFactory.shutdown();

    const requests = await receiver.stop();
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.path, '/loki/api/v1/push');
    assert.equal(
      request.auth,
      `Basic ${Buffer.from('123456:test-write-token').toString('base64')}`,
    );

    const payload = z
      .object({
        streams: z.array(
          z.object({
            stream: z.object({ service: z.string() }),
            values: z.array(z.tuple([z.string(), z.string()])),
          }),
        ),
      })
      .parse(JSON.parse(request.body));
    const [stream] = payload.streams;
    assert.ok(stream);
    assert.equal(stream.stream.service, 'api');
    const [entry] = stream.values;
    assert.ok(entry);
    assert.equal(
      z.object({ msg: z.string() }).parse(JSON.parse(entry[1])).msg,
      'Loki transport test',
    );
  } catch (error) {
    await receiver.stop().catch(() => undefined);
    throw error;
  }
});
