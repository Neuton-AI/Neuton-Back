import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { diag, logs, metrics, trace } from '@opentelemetry/api';
import { resolveTelemetryExportConfig } from '../src/telemetry/exporters.js';

test('telemetry is opt-in and an invalid endpoint only disables its own signal', () => {
  const disabled = resolveTelemetryExportConfig({
    TELEMETRY_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
  });
  assert.equal(disabled.logs.enabled, false);
  assert.equal(disabled.traces.enabled, false);
  assert.equal(disabled.metrics.enabled, false);

  const partial = resolveTelemetryExportConfig({
    TELEMETRY_LOGS_ENABLED: 'true',
    TELEMETRY_TRACES_ENABLED: 'true',
    TELEMETRY_METRICS_ENABLED: 'true',
    TELEMETRY_OTLP_ENDPOINT: 'invalid-url',
    TELEMETRY_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:4318/v1/traces',
  });
  assert.deepEqual(partial.configWarnings, [
    'invalid_logs_endpoint',
    'invalid_metrics_endpoint',
  ]);
  assert.equal(partial.logs.enabled, false);
  assert.equal(partial.traces.enabled, true);
  assert.equal(partial.metrics.enabled, false);
});

test('the app environment loads with a missing endpoint or credential', () => {
  const childEnv = {
    ...process.env,
    TELEMETRY_LOGS_ENABLED: 'true',
    TELEMETRY_METRICS_ENABLED: 'true',
    TELEMETRY_OTLP_METRICS_ENDPOINT: 'https://collector.invalid/v1/metrics',
  };
  Reflect.deleteProperty(childEnv, 'TELEMETRY_OTLP_ENDPOINT');
  Reflect.deleteProperty(childEnv, 'TELEMETRY_OTLP_LOGS_ENDPOINT');
  Reflect.deleteProperty(childEnv, 'TELEMETRY_OTLP_TOKEN');

  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `await import('./src/env.ts');
      const { resolveTelemetryExportConfig } = await import('./src/telemetry/exporters.ts');
      const telemetryExportConfig = resolveTelemetryExportConfig(process.env);
      console.log(telemetryExportConfig.configWarnings.join(','));`,
    ],
    { env: childEnv, encoding: 'utf8', timeout: 10_000, windowsHide: true },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /missing_logs_endpoint/);
  assert.match(child.stdout, /missing_metrics_token/);
});

async function eventually(check: () => boolean, description: string) {
  const end = performance.now() + 5_000;
  while (!check()) {
    assert.ok(performance.now() < end, description);
    await delay(10);
  }
}

test('rejecting, hanging, and recovering exporters leave requests and healthy signals working', {
  timeout: 25_000,
}, async () => {
  const capture: { path: string; body: string }[] = [];
  const stdout: string[] = [];
  const writes: string[] = [];
  const responses = new Map<string, 'reject' | 'hang'>();
  let reportWrite: ((label: string) => void) | undefined;

  const server = createServer((request, response) => {
    const path = request.url ?? '/';
    request.setEncoding('utf8');
    let body = '';
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      if (path === '/write') {
        writes.push(body);
        reportWrite?.(body);
        response.writeHead(201).end();
        return;
      }
      capture.push({ path, body });
      const behavior = responses.get(path);
      if (behavior === 'hang') return;
      if (behavior === 'reject') {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });

  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;

    process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT = '1';
    const { initTelemetry } = await import('../src/telemetry/bootstrap.js');
    const handle = initTelemetry({
      env: {
        NODE_ENV: 'test',
        TELEMETRY_LOGS_ENABLED: 'true',
        TELEMETRY_TRACES_ENABLED: 'true',
        TELEMETRY_TRACE_UNKNOWN_PERCENT: '100',
        TELEMETRY_METRICS_ENABLED: 'true',
        TELEMETRY_OTLP_ENDPOINT: origin,
        TELEMETRY_EXPORT_TIMEOUT_MS: '1200',
        TELEMETRY_SHUTDOWN_TIMEOUT_MS: '300',
        TELEMETRY_LOGS_MAX_QUEUE_SIZE: '4',
        TELEMETRY_LOGS_MAX_BATCH_SIZE: '1',
        TELEMETRY_TRACES_SCHEDULED_DELAY_MS: '10',
        TELEMETRY_METRICS_EXPORT_INTERVAL_MS: '150',
        TELEMETRY_FAILURE_THRESHOLD: '1',
        TELEMETRY_RECOVERY_PROBE_INTERVAL_MS: '35',
        TELEMETRY_RECOVERY_PROBE_TIMEOUT_MS: '500',
      },
    });

    try {
      assert.deepEqual(handle.enabledSignals, ['logs', 'traces', 'metrics']);
      const { delivery } = handle;
      const logger = logs.getLogger('delivery-test');
      const tracer = trace.getTracer('delivery-test');
      const counter = metrics.getMeter('delivery-test').createCounter('writes');
      reportWrite = (label) => {
        delivery.writeApplicationStdout(label, (line) => stdout.push(line));
        logger.emit({ body: label });
        tracer.startSpan(label).end();
        counter.add(1, { phase: label });
      };

      const write = async (label: string) => {
        const response = await fetch(`${origin}/write`, {
          method: 'POST',
          body: label,
          signal: AbortSignal.timeout(2_000),
        });
        assert.equal(response.status, 201);
      };
      const captured = (path: string, label: string) =>
        capture.some((item) => item.path === path && item.body.includes(label));

      await write('healthy-write');
      for (const path of ['/v1/logs', '/v1/traces', '/v1/metrics']) {
        await eventually(() => captured(path, 'healthy-write'), path);
      }
      assert.deepEqual(stdout, ['healthy-write']);

      await eventually(
        () => delivery.logs.snapshot().exportedItems === 1,
        'healthy log export acknowledged',
      );
      responses.set('/v1/logs', 'reject');
      for (let index = 0; index < 7; index += 1) {
        logger.emit({ body: `queued-log-${index}` });
      }
      await eventually(
        () => delivery.logs.isOutage(),
        'log rejection opens circuit',
      );
      assert.equal(delivery.logs.snapshot().droppedQueueFull, 3);
      assert.equal(delivery.logs.snapshot().droppedOutage, 3);
      assert.equal(delivery.logs.snapshot().droppedExportFailure, 1);
      await write('logging-outage-write');
      await eventually(
        () =>
          captured('/v1/traces', 'logging-outage-write') &&
          captured('/v1/metrics', 'logging-outage-write'),
        'healthy traces and metrics during logging outage',
      );
      assert.deepEqual(stdout, ['healthy-write']);
      assert.equal(delivery.logs.snapshot().suppressedStdoutLogs, 1);
      diag.error('synthetic diagnostic');
      assert.ok(delivery.suppressedDiagnostics > 0);
      await eventually(
        () => delivery.logs.snapshot().probeFailures > 0,
        'rejected probe',
      );

      responses.delete('/v1/logs');
      await eventually(
        () => delivery.logs.isHealthy(),
        'scheduled log probe recovers',
      );
      const afterRecovery = capture.length;
      responses.set('/v1/traces', 'hang');
      await write('trace-timeout-write');
      await eventually(
        () => delivery.traces.isOutage(),
        'trace timeout opens circuit',
      );
      assert.equal(delivery.traces.snapshot().timedOutExports, 1);
      await write('tracing-outage-write');
      await eventually(
        () =>
          captured('/v1/logs', 'tracing-outage-write') &&
          captured('/v1/metrics', 'tracing-outage-write'),
        'healthy logs and metrics during trace outage',
      );
      assert.deepEqual(stdout, [
        'healthy-write',
        'trace-timeout-write',
        'tracing-outage-write',
      ]);
      assert.ok(
        capture
          .slice(afterRecovery)
          .every(
            ({ path, body }) =>
              path !== '/v1/logs' ||
              !/logging-outage-write|queued-log-/.test(body),
          ),
      );

      responses.delete('/v1/traces');
      await eventually(
        () => delivery.traces.isHealthy(),
        'scheduled trace probe recovers',
      );
      await write('recovered-write');
      await eventually(
        () => captured('/v1/traces', 'recovered-write'),
        'new trace after recovery',
      );
      assert.equal(captured('/v1/traces', 'tracing-outage-write'), false);

      responses.set('/v1/metrics', 'reject');
      await write('metrics-rejected-write');
      await eventually(
        () => delivery.metrics.isOutage(),
        'metric rejection opens circuit',
      );
      await write('metrics-outage-write');
      await eventually(
        () =>
          captured('/v1/logs', 'metrics-outage-write') &&
          captured('/v1/traces', 'metrics-outage-write'),
        'healthy logs and traces during metric outage',
      );
      assert.equal(stdout.at(-1), 'metrics-outage-write');
      responses.delete('/v1/metrics');
      await eventually(
        () => delivery.metrics.isHealthy(),
        'scheduled metrics probe recovers',
      );
      const metricRecovery = capture.length;
      const retryMetric = setInterval(() => {
        counter.add(1, { phase: 'metrics-recovered' });
      }, 25);
      try {
        await eventually(
          () => captured('/v1/metrics', 'metrics-recovered'),
          'new metrics after recovery',
        );
      } finally {
        clearInterval(retryMetric);
      }
      assert.ok(
        capture
          .slice(metricRecovery)
          .every(
            ({ path, body }) =>
              path !== '/v1/metrics' || !body.includes('metrics-outage-write'),
          ),
      );
      assert.deepEqual(writes, [
        'healthy-write',
        'logging-outage-write',
        'trace-timeout-write',
        'tracing-outage-write',
        'recovered-write',
        'metrics-rejected-write',
        'metrics-outage-write',
      ]);

      responses.set('/v1/logs', 'hang');
      logger.emit({ body: 'shutdown-hang' });
      await eventually(
        () => captured('/v1/logs', 'shutdown-hang'),
        'shutdown starts with an export in flight',
      );
      const shutdownStarted = performance.now();
      await handle.shutdown();
      assert.ok(performance.now() - shutdownStarted < 1_000);
    } finally {
      await handle.shutdown();
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
