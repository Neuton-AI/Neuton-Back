import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { z } from 'zod';
import {
  buildScopedLookupQuery,
  buildTraceLink,
  escapeLogQlValue,
  renderDashboard,
} from './dashboards/render.js';

const testDataSources = {
  DS_LOKI: 'loki-test-uid',
  DS_TEMPO: 'tempo-test-uid',
  DS_MIMIR: 'mimir-test-uid',
  DS_FARO: 'faro-test-uid',
};

const dashboardFiles = [
  'overview.json',
  'documents.json',
  'dependencies.json',
  'investigation.json',
] as const;

const renderedDashboardSchema = z.object({
  annotations: z.object({
    list: z.array(z.object({ expr: z.string() })),
  }),
  templating: z.object({
    list: z.array(z.object({ name: z.string() })),
  }),
});

const sharedAccessSchema = z.object({
  accessControl: z.object({
    requiresAuth: z.boolean(),
  }),
});

test('all four dashboards render with shared environment/service filters, release overlay, and no unresolved placeholders', () => {
  for (const file of dashboardFiles) {
    const rendered = renderDashboard(
      new URL(`./dashboards/${file}`, import.meta.url),
      testDataSources,
    );
    const serialized = JSON.stringify(rendered);
    assert.equal(
      serialized.includes('${DS_'),
      false,
      `${file} has unresolved DS placeholder`,
    );

    const parsed = renderedDashboardSchema.parse(rendered);
    const [annotation] = parsed.annotations.list;
    assert.equal(parsed.annotations.list.length, 1);
    assert.ok(annotation);
    assert.match(annotation.expr, /event="deployment_succeeded"/);
    assert.match(annotation.expr, /deployment_environment_name="\$environment"/);

    const names = parsed.templating.list.map((t) => t.name);
    assert.ok(names.includes('environment'), `${file} missing environment filter`);
    assert.ok(names.includes('service'), `${file} missing service filter`);
  }
});

test('overview excludes probes and SSE stream lifetimes from interactive p95 and enforces minimum traffic for error ratio', () => {
  const overview = renderDashboard(
    new URL('./dashboards/overview.json', import.meta.url),
    testDataSources,
  );
  const serialized = JSON.stringify(overview);
  assert.match(serialized, /neuton_operation_class!=\\"probe\\"/);
  assert.match(serialized, /neuton_operation_class!=\\"stream\\"/);
  assert.match(serialized, />= 20/);
  assert.match(serialized, /Insufficient data/);
});

test('dependencies dashboard groups by stable capability with optional provider filter', () => {
  const deps = renderDashboard(
    new URL('./dashboards/dependencies.json', import.meta.url),
    testDataSources,
  );
  const parsed = renderedDashboardSchema.parse(deps);
  assert.ok(parsed.templating.list.some((t) => t.name === 'provider'));
  const serialized = JSON.stringify(deps);
  assert.match(serialized, /sum by \(neuton_dependency, neuton_outcome\)/);
  assert.match(serialized, /sum by \(le, neuton_dependency\)/);
});

test('investigation dashboard supports all 14 lookup keys, escapes user input, isolates environments, and suppresses broken trace links', () => {
  const inv = renderDashboard(
    new URL('./dashboards/investigation.json', import.meta.url),
    testDataSources,
  );
  const templates = renderedDashboardSchema
    .parse(inv)
    .templating.list.map((t) => t.name);
  for (const key of [
    'diagnostic_id',
    'trace_id',
    'request_id',
    'shop_id',
    'user_id',
    'document_id',
    'upload_id',
    'job_run_id',
    'sync_run_id',
    'mutation_id',
    'billing_event_id',
    'error_code',
    'fingerprint',
    'version',
  ]) {
    assert.ok(templates.includes(key), `Missing investigation lookup key: ${key}`);
  }

  assert.equal(escapeLogQlValue('abc" | drop'), 'abc\\" | drop');
  const query = buildScopedLookupQuery({
    environment: 'production',
    field: 'uploadId',
    value: '11111111-1111-4111-8111-111111111111',
  });
  assert.match(query, /deployment_environment_name="production"/);
  assert.throws(() =>
    buildScopedLookupQuery({
      environment: 'rogue-env',
      field: 'uploadId',
      value: 'abc',
    }),
  );

  assert.equal(
    buildTraceLink({
      traceId: '0123456789abcdef0123456789abcdef',
      traceFlags: '00',
      tempoUid: 'tempo-test-uid',
    }),
    undefined,
  );
  const sampledLink = buildTraceLink({
    traceId: '0123456789abcdef0123456789abcdef',
    traceFlags: '01',
    tempoUid: 'tempo-test-uid',
  });
  assert.ok(sampledLink?.includes('tempo-test-uid'));

  const shared = sharedAccessSchema.parse(
    JSON.parse(
      readFileSync(new URL('./dashboards/shared.json', import.meta.url), 'utf8'),
    ),
  );
  assert.equal(shared.accessControl.requiresAuth, true);
});
