import './support/testEnv.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

interface CapturedRequest {
  path: string | undefined;
  auth: string | undefined;
  body: string;
}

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

  const [ready] = (await once(worker, 'message')) as [{ type: 'ready'; port: number }];
  return {
    port: ready.port,
    async stop(): Promise<CapturedRequest[]> {
      worker.postMessage('stop');
      const [stopped] = (await once(worker, 'message')) as [
        { type: 'stopped'; requests: CapturedRequest[] },
      ];
      await worker.terminate();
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

    const { apiLogger, loggerFactory } = await import('../src/lib/logger/index.js');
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

    const payload = JSON.parse(request.body) as {
      streams: Array<{ stream: { service: string }; values: Array<[string, string]> }>;
    };
    const [stream] = payload.streams;
    assert.ok(stream);
    assert.equal(stream.stream.service, 'api');
    const [entry] = stream.values;
    assert.ok(entry);
    assert.equal((JSON.parse(entry[1]) as { msg: string }).msg, 'Loki transport test');
  } catch (error) {
    await receiver.stop().catch(() => {});
    throw error;
  }
});
