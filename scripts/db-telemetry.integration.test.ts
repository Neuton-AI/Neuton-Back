import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const run = promisify(execFile);
const backend = new URL('../', import.meta.url);

const integer = z.union([z.string(), z.number()]);
const attribute = z.object({
  key: z.string(),
  value: z.object({
    stringValue: z.string().optional(),
    intValue: integer.optional(),
  }),
});
const spanModel = z.object({
  name: z.string(),
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().optional(),
  startTimeUnixNano: z.string(),
  endTimeUnixNano: z.string(),
  attributes: z.array(attribute).optional(),
  status: z
    .object({ code: z.number().optional(), message: z.string().optional() })
    .optional(),
  events: z.array(z.unknown()).optional(),
});
const dataPoint = z.object({
  attributes: z.array(attribute),
  asInt: integer.optional(),
  asDouble: z.number().optional(),
  count: integer.optional(),
  sum: z.number().optional(),
});
const dataPoints = z.object({ dataPoints: z.array(dataPoint) });
const metricModel = z.object({
  name: z.string(),
  unit: z.string(),
  sum: dataPoints.optional(),
  histogram: dataPoints.optional(),
});
const tracesExport = z.object({
  resourceSpans: z.array(
    z.object({
      resource: z.object({ attributes: z.array(attribute) }),
      scopeSpans: z.array(z.object({ spans: z.array(spanModel) })),
    }),
  ),
});
const metricsExport = z.object({
  resourceMetrics: z.array(
    z.object({
      scopeMetrics: z.array(z.object({ metrics: z.array(metricModel) })),
    }),
  ),
});

function attrs(attributes: z.infer<typeof attribute>[] = []) {
  return Object.fromEntries(
    attributes.map(({ key, value }) => [
      key,
      value.stringValue ?? value.intValue,
    ]),
  );
}

function spansFor(spans: z.infer<typeof spanModel>[], rootName: string) {
  const root = spans.find(({ name }) => name === rootName);
  assert.ok(root, `missing ${rootName}`);
  const children = spans.filter(
    ({ parentSpanId }) => parentSpanId === root.spanId,
  );
  assert.ok(children.every(({ traceId }) => traceId === root.traceId));
  return children.sort((a, b) =>
    Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)),
  );
}

function totals(points: z.infer<typeof dataPoint>[], dimension: string) {
  const counts: Record<string, number> = {};
  for (const point of points) {
    const key = attrs(point.attributes)[dimension];
    assert.ok(typeof key === 'string');
    const counter = point.asInt ?? point.asDouble;
    const value = Number(counter ?? point.count);
    assert.ok(Number.isSafeInteger(value) && value >= 0);
    counts[key] = (counts[key] ?? 0) + value;
  }
  return counts;
}

test('compiled Postgres.js execution and the pg listener export safe spans and unsampled metrics', {
  skip: skipWithoutDisposableDatabase,
  timeout: 120_000,
}, async () => {
  if (!existsSync(new URL('dist/telemetry/database.js', backend))) {
    await run(
      process.execPath,
      ['./node_modules/typescript-7/bin/tsc', '-p', 'tsconfig.build.json'],
      { cwd: backend },
    );
  }

  const batches: { path: string; bytes: Buffer }[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      batches.push({ path: req.url ?? '', bytes: Buffer.concat(chunks) });
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      collector.once('error', reject);
      collector.listen(0, '127.0.0.1', resolve);
    });
    const address = collector.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    // Use an explicit synthetic environment for the compiled service bootstrap.
    await run(
      process.execPath,
      [
        '--import',
        './dist/telemetry/bootstrap.js',
        './scripts/support/db-telemetry-fixture.mjs',
      ],
      {
        cwd: backend,
        timeout: 40_000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          NEUTON_SKIP_ENV_FILES: '1',
          NODE_ENV: 'test',
          NEUTON_SERVICE_NAME: 'neuton-api',
          DATABASE_URL: testDatabaseUrl,
          DIRECT_DATABASE_URL: testDatabaseUrl,
          UPSTASH_REDIS_URL: 'redis://127.0.0.1:1',
          SCRAPY_API_BASE_URL: 'http://127.0.0.1:1',
          SCRAPY_API_KEY: 'synthetic-scrapy-key',
          R2_ACCOUNT_ID: 'synthetic-account',
          R2_ACCESS_KEY_ID: 'synthetic-access-key',
          R2_SECRET_ACCESS_KEY: 'synthetic-secret-key',
          R2_BUCKET_NAME: 'synthetic-bucket',
          GEMINI_API_KEY: 'synthetic-gemini-key',
          NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT: `${base}/v1/traces`,
          TELEMETRY_METRICS_ENABLED: 'true',
          TELEMETRY_OTLP_METRICS_ENDPOINT: `${base}/v1/metrics`,
          TELEMETRY_METRICS_EXPORT_INTERVAL_MS: '60000',
          TELEMETRY_TRACE_CRITICAL_PERCENT: '100',
          TELEMETRY_TRACE_PROBE_PERCENT: '0',
        },
      },
    );
  } finally {
    await new Promise<void>((resolve) => {
      collector.close(() => {
        resolve();
      });
      collector.closeAllConnections();
    });
  }

  for (const { bytes } of batches) {
    for (const canary of [
      't22_raw_canary',
      't22_tagged_canary',
      't22_unexecuted_canary',
      '$1',
      't22_bind_canary',
      't22_rollback_canary',
      't22_error_canary',
      't22_private_failure',
      't22_private_table',
      't22_savepoint_canary',
      't22_client_error_canary',
      't22_unknown_error_canary',
      't22_missing_database_canary',
      'Z9Z99',
      '730b5d1e-52dd-4ce6-8229-45f8b7b7d1ab',
      'neuton_document_changes',
      'neuton_test_runner',
      'neuton_disposable',
    ]) {
      assert.ok(!bytes.includes(canary), `OTLP payload includes ${canary}`);
    }
  }

  const spans = batches
    .filter(({ path }) => path === '/v1/traces')
    .flatMap(({ bytes }) => {
      const { resourceSpans } = tracesExport.parse(
        JSON.parse(bytes.toString()),
      );
      return resourceSpans.flatMap(({ resource, scopeSpans }) => {
        assert.equal(attrs(resource.attributes)['service.name'], 'neuton-api');
        return scopeSpans.flatMap((scope) => scope.spans);
      });
    });

  const census = spansFor(spans, 'fixture.census');
  const commands = [
    'SELECT',
    'INSERT',
    'UPDATE',
    'BEGIN',
    'INSERT',
    'SELECT',
    'ROLLBACK',
    'SELECT',
    'SELECT',
  ];
  assert.deepEqual(
    census.map((span) => attrs(span.attributes)['db.operation.name']),
    commands,
  );
  assert.deepEqual(
    census.map((span) => {
      const count = attrs(span.attributes)['neuton.database.rows_affected'];
      return count === undefined ? undefined : Number(count);
    }),
    [undefined, 1, 0, undefined, 1, undefined, undefined, undefined, undefined],
  );
  assert.deepEqual(
    census.map((span) => attrs(span.attributes)['db.collection.name']),
    [
      undefined,
      'users',
      'users',
      undefined,
      'users',
      undefined,
      undefined,
      'users',
      undefined,
    ],
  );
  assert.deepEqual(
    census.map((span) => attrs(span.attributes)['db.response.status_code']),
    [
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '22012',
      undefined,
      undefined,
      '22012',
    ],
  );
  assert.deepEqual(
    census.map((span) => span.status?.code),
    [1, 1, 1, 1, 1, 2, 1, 1, 2],
  );

  const transaction = spansFor(spans, 'fixture.savepoint').map((span) =>
    attrs(span.attributes),
  );
  assert.deepEqual(
    transaction.map((a) => a['db.operation.name']),
    ['BEGIN', 'SAVEPOINT', 'SELECT', 'ROLLBACK_TO', 'COMMIT'],
  );
  assert.deepEqual(
    transaction.map((a) => a['neuton.database.command_tag']),
    ['BEGIN', 'SAVEPOINT', 'SELECT', 'ROLLBACK', 'COMMIT'],
  );
  assert.equal(spansFor(spans, 'fixture.cursor').length, 1);
  assert.equal(spansFor(spans, 'fixture.queued').length, 1);
  const privateTable = spansFor(spans, 'fixture.private-table');
  assert.equal(privateTable.length, 2);
  assert.equal(
    attrs(privateTable[0]?.attributes)['db.collection.name'],
    undefined,
  );
  assert.equal(
    attrs(privateTable[1]?.attributes)['db.response.status_code'],
    undefined,
  );
  assert.equal(privateTable[1]?.status?.code, 2);
  assert.ok(!spans.some(({ name }) => name === 'fixture.unsampled'));
  for (const name of ['fixture.listener', 'fixture.listener-recovery']) {
    const listener = spansFor(spans, name);
    assert.deepEqual(
      listener.map((span) => span.name),
      ['postgres.connect', 'postgres.subscribe'],
    );
    assert.ok(
      listener.every(
        (span) =>
          attrs(span.attributes)['neuton.database.source'] === 'pg-listener',
      ),
    );
  }
  const [failedListen] = spansFor(spans, 'fixture.listener-failure');
  assert.equal(failedListen?.name, 'postgres.connect');
  assert.equal(failedListen.status?.code, 2);
  assert.equal(
    attrs(failedListen.attributes)['db.response.status_code'],
    '3D000',
  );
  const queries = spans.filter(({ name }) => name === 'postgres.query');
  assert.equal(queries.length, 18);
  const allowedAttributes = new Set([
    'db.system.name',
    'db.operation.name',
    'db.collection.name',
    'db.response.status_code',
    'neuton.database.operation',
    'neuton.database.source',
    'neuton.outcome',
    'neuton.database.command_tag',
    'neuton.database.rows_affected',
  ]);
  for (const span of queries) {
    assert.ok(span.parentSpanId);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.ok(span.attributes?.every(({ key }) => allowedAttributes.has(key)));
    assert.equal(span.status?.message, undefined);
    assert.equal(span.events?.length ?? 0, 0);
  }

  const metrics = batches
    .filter(({ path }) => path === '/v1/metrics')
    .flatMap(({ bytes }) => {
      const { resourceMetrics } = metricsExport.parse(
        JSON.parse(bytes.toString()),
      );
      return resourceMetrics.flatMap(({ scopeMetrics }) =>
        scopeMetrics.flatMap((scope) => scope.metrics),
      );
    });
  const counters = metrics.filter(
    ({ name }) => name === 'neuton.database.query.operations',
  );
  const durations = metrics.filter(
    ({ name }) => name === 'neuton.database.query.duration',
  );
  const transitions = metrics.filter(
    ({ name }) => name === 'neuton.database.listener.transitions',
  );
  const listener = metrics.filter(
    ({ name }) => name === 'neuton.database.listener.operations',
  );
  assert.deepEqual(
    totals(
      counters.flatMap((m) => m.sum?.dataPoints ?? []),
      'neuton.outcome',
    ),
    { success: 18, error: 4 },
  );
  assert.deepEqual(
    totals(
      durations.flatMap((m) => m.histogram?.dataPoints ?? []),
      'neuton.outcome',
    ),
    { success: 18, error: 4 },
  );
  assert.deepEqual(
    totals(
      transitions.flatMap((m) => m.sum?.dataPoints ?? []),
      'neuton.database.state',
    ),
    { ready: 1, lost: 1, recovered: 1 },
  );
  assert.deepEqual(
    totals(
      listener.flatMap((m) => m.sum?.dataPoints ?? []),
      'neuton.database.operation',
    ),
    { connect: 3, subscribe: 2 },
  );
  assert.ok(durations.every(({ unit }) => unit === 's'));
  assert.ok(!metrics.some(({ name }) => /pool|acquir/i.test(name)));
});
