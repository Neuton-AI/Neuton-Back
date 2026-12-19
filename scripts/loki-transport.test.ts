import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

function runChild(scriptPath: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
        env,
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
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

test('production always ships to Loki and prints pretty logs to stdout', async () => {
  const receiver = await startReceiverWorker();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    GRAFANA_LOG_URL: `http://127.0.0.1:${receiver.port}/loki/api/v1/push`,
    GRAFANA_LOKI_USER: '123456',
    GRAFANA_LOKI_TOKEN: 'test-write-token',
  };
  delete env.SEND_LOCAL_LOGS;

  let result: { status: number | null; stdout: string; stderr: string };
  let requests: CapturedRequest[];
  try {
    result = await runChild(
      fileURLToPath(new URL('./support/logger-prod-child.ts', import.meta.url)),
      env,
    );
  } finally {
    requests = await receiver.stop();
  }

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /prod fan-out test/);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  const payload = JSON.parse(request.body) as {
    streams: Array<{ values: Array<[string, string]> }>;
  };
  const [stream] = payload.streams;
  assert.ok(stream);
  assert.equal(
    (JSON.parse(stream.values[0]![1]) as { msg: string }).msg,
    'prod fan-out test',
  );
});
