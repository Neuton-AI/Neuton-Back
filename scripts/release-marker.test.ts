import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import {
  createVerifiedRelease,
  type VerifiedRelease,
} from '../ops/observability/releases/contract.js';
import { openReleaseDedupeStore } from '../ops/observability/releases/dedupe.js';
import {
  buildOtlpReleasePayload,
  createOtlpReleasePublisher,
  ReleasePublishConfigError,
  resolveOtlpLogsEndpoint,
} from '../ops/observability/releases/publish.js';
import {
  executeReleaseMarkerRun,
  reconcileHostReleases,
} from '../ops/observability/releases/run.js';

const SHA_A = '2030306d2709eb1d435b61a5436b5cdc9153772d';
const SHA_B = 'b4cc74bc9505bbe5d1aaccc97a9cc05b9c0778a0';
const OTLP_AUTH = 'Basic c3ludGhldGljLW90bHAtdG9rZW4=';
const RENDER_KEY = 'rnd_synthetic_read_key_12345';
const PAGES_TOKEN = 'cf_synthetic_pages_read_token_12345';

const capturedPayloadSchema = z.object({
  resourceLogs: z.array(
    z.object({
      scopeLogs: z.array(
        z.object({
          logRecords: z.array(
            z.object({
              body: z.object({ stringValue: z.string() }),
            }),
          ),
        }),
      ),
    }),
  ),
});

interface CapturedOtlpRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly bodyString: string;
}

async function startLoopbackOtlpCollector(
  handler?: (
    reqUrl: string,
    bodyString: string,
  ) => {
    readonly status: number;
    readonly location?: string;
    readonly delayMs?: number;
  },
): Promise<{
  readonly endpoint: string;
  readonly requests: CapturedOtlpRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: CapturedOtlpRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const parsed = capturedPayloadSchema.parse(JSON.parse(text));
      const bodyString =
        parsed.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.body.stringValue ??
        '';
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        bodyString,
      });
      const directive = handler
        ? handler(req.url ?? '', bodyString)
        : { status: 200 };
      const finish = () => {
        if (directive.location) {
          res.setHeader('location', directive.location);
        }
        res.statusCode = directive.status;
        res.end('{}');
      };
      if (directive.delayMs && directive.delayMs > 0) {
        const timer = setTimeout(finish, directive.delayMs);
        req.on('close', () => {
          clearTimeout(timer);
        });
      } else {
        finish();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    endpoint: `http://127.0.0.1:${address.port}/otlp`,
    requests,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

function sampleRelease(
  overrides: Partial<VerifiedRelease> = {},
): VerifiedRelease {
  return createVerifiedRelease({
    event: 'deployment_succeeded',
    platform: 'render',
    environment: 'production',
    service: 'neuton-api',
    version: SHA_A,
    deploymentId: 'dep-100',
    action: 'deploy',
    timestamp: '2026-12-29T14:32:00.000Z',
    ...overrides,
  });
}

test('rejects insecure or malformed OTLP publisher endpoints and credentials', () => {
  assert.equal(
    resolveOtlpLogsEndpoint('https://otlp.grafana.net/otlp').href,
    'https://otlp.grafana.net/otlp/v1/logs',
  );
  assert.equal(
    resolveOtlpLogsEndpoint('https://otlp.grafana.net/otlp/v1/logs').href,
    'https://otlp.grafana.net/otlp/v1/logs',
  );
  assert.throws(
    () => resolveOtlpLogsEndpoint('http://otlp.grafana.net/otlp'),
    ReleasePublishConfigError,
  );
  assert.throws(
    () => resolveOtlpLogsEndpoint('https://user:pass@otlp.grafana.net/otlp'),
    ReleasePublishConfigError,
  );
  assert.throws(
    () =>
      createOtlpReleasePublisher({
        endpoint: 'https://otlp.grafana.net/otlp',
        authorizationHeader: 'not-a-valid-header',
      }),
    ReleasePublishConfigError,
  );
});

test('builds OTLP log record with actual completion timestamp distinct from delayed observed time', () => {
  const release = sampleRelease({
    timestamp: '2026-12-29T14:32:00.000Z',
    action: 'rollback',
  });
  const delayedObservedMs = Date.parse('2026-12-29T14:47:00.000Z');
  const payload = buildOtlpReleasePayload(release, delayedObservedMs);
  const [resourceLog] = payload.resourceLogs;
  assert.deepEqual(resourceLog.resource.attributes, [
    { key: 'service.name', value: { stringValue: 'neuton-api' } },
    { key: 'service.version', value: { stringValue: SHA_A } },
    {
      key: 'deployment.environment.name',
      value: { stringValue: 'production' },
    },
  ]);
  const [logRecord] = resourceLog.scopeLogs[0].logRecords;
  assert.equal(
    logRecord.timeUnixNano,
    (BigInt(Date.parse('2026-12-29T14:32:00.000Z')) * 1_000_000n).toString(),
  );
  assert.equal(
    logRecord.observedTimeUnixNano,
    (BigInt(delayedObservedMs) * 1_000_000n).toString(),
  );
  const body: unknown = JSON.parse(logRecord.body.stringValue);
  assert.deepEqual(body, {
    schemaVersion: 1,
    timestamp: '2026-12-29T14:32:00.000Z',
    level: 'info',
    service: 'neuton-api',
    environment: 'production',
    version: SHA_A,
    entryPoint: 'release',
    event: 'deployment_succeeded',
    deploymentId: 'dep-100',
    action: 'rollback',
    platform: 'render',
  });
});

test('emits one marker per verified service, deduplicates across runs, and keeps same-SHA redeploys distinct', async () => {
  const collector = await startLoopbackOtlpCollector();
  const dir = await mkdtemp(join(tmpdir(), 'neuton-release-dedupe-'));
  const statePath = join(dir, 'dedupe.json');
  try {
    const publisher = createOtlpReleasePublisher({
      endpoint: collector.endpoint,
      authorizationHeader: OTLP_AUTH,
    });
    const colocated = [
      sampleRelease({ service: 'neuton-api', deploymentId: 'dep-200' }),
      sampleRelease({ service: 'neuton-worker', deploymentId: 'dep-200' }),
    ];

    const firstStore = await openReleaseDedupeStore({ filePath: statePath });
    const firstSummary = await publisher.publishAll(colocated, firstStore);
    await firstStore.save();
    assert.equal(firstSummary.published, 2);
    assert.equal(firstSummary.duplicates, 0);
    assert.equal(firstSummary.failed, 0);
    assert.equal(collector.requests.length, 2);
    const [firstRequest] = collector.requests;
    assert.ok(firstRequest);
    assert.equal(firstRequest.url, '/otlp/v1/logs');
    assert.equal(firstRequest.authorization, OTLP_AUTH);

    // Second run reloads dedupe state from disk and skips both duplicates.
    const secondStore = await openReleaseDedupeStore({ filePath: statePath });
    const duplicateSummary = await publisher.publishAll(colocated, secondStore);
    assert.equal(duplicateSummary.published, 0);
    assert.equal(duplicateSummary.duplicates, 2);
    assert.equal(collector.requests.length, 2);

    // Same-SHA redeploy with a new deployment ID emits fresh markers.
    const redeploy = [
      sampleRelease({
        service: 'neuton-api',
        deploymentId: 'dep-201',
        timestamp: '2026-12-29T15:00:00.000Z',
      }),
    ];
    const redeploySummary = await publisher.publishAll(redeploy, secondStore);
    assert.equal(redeploySummary.published, 1);
    assert.equal(collector.requests.length, 3);
  } finally {
    await collector.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('dedupe store bounds entry count and recovers safely from corrupt state files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'neuton-release-bounds-'));
  const statePath = join(dir, 'dedupe.json');
  try {
    let clock = 1_000_000;
    const store = await openReleaseDedupeStore({
      filePath: statePath,
      maxEntries: 2,
      now: () => {
        clock += 1_000;
        return clock;
      },
    });
    store.record(sampleRelease({ deploymentId: 'dep-1' }), 'delivered');
    store.record(sampleRelease({ deploymentId: 'dep-2' }), 'delivered');
    store.record(sampleRelease({ deploymentId: 'dep-3' }), 'delivered');
    await store.save();
    assert.equal(store.entries().length, 2);
    assert.equal(store.has(sampleRelease({ deploymentId: 'dep-1' })), false);
    assert.equal(store.has(sampleRelease({ deploymentId: 'dep-2' })), true);
    assert.equal(store.has(sampleRelease({ deploymentId: 'dep-3' })), true);

    await writeFile(statePath, '{not valid json', 'utf8');
    const recovered = await openReleaseDedupeStore({ filePath: statePath });
    assert.equal(recovered.entries().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('best-effort delivery handles rejected, redirected and timed-out OTLP responses without blocking or replaying', async () => {
  const collector = await startLoopbackOtlpCollector((_url, bodyString) => {
    const body = z
      .object({ deploymentId: z.string() })
      .parse(JSON.parse(bodyString));
    if (body.deploymentId === 'dep-500') return { status: 503 };
    if (body.deploymentId === 'dep-302') {
      return { status: 302, location: 'https://evil.example/steal' };
    }
    return { status: 200, delayMs: 200 };
  });
  try {
    const dedupe = await openReleaseDedupeStore();
    const publisher = createOtlpReleasePublisher({
      endpoint: collector.endpoint,
      authorizationHeader: OTLP_AUTH,
      timeoutMs: 50,
    });
    const releases = [
      sampleRelease({ deploymentId: 'dep-500' }),
      sampleRelease({ deploymentId: 'dep-302' }),
      sampleRelease({ deploymentId: 'dep-timeout' }),
    ];
    const summary = await publisher.publishAll(releases, dedupe);
    assert.equal(summary.published, 0);
    assert.equal(summary.failed, 3);
    const [r0, r1, r2] = summary.results;
    assert.ok(r0 && r1 && r2);
    assert.equal(r0.failureReason, 'http_error');
    assert.equal(r0.httpStatus, 503);
    assert.equal(r1.failureReason, 'redirect_blocked');
    assert.equal(r2.failureReason, 'timeout');
    assert.ok(!JSON.stringify(summary).includes(OTLP_AUTH));

    // Dropped records are NOT replayed on a subsequent invocation.
    const replay = await publisher.publishAll(releases, dedupe);
    assert.equal(replay.published, 0);
    assert.equal(replay.failed, 0);
    assert.equal(replay.duplicates, 3);
  } finally {
    await collector.close();
  }
});

test('reconciles host-initiated Render and Pages deploys and handles explicit rollback runs', async () => {
  const collector = await startLoopbackOtlpCollector();
  try {
    const renderFetch: typeof fetch = (input) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes('/deploys?')) {
        return Promise.resolve(
          new Response(
            JSON.stringify([
              {
                deploy: {
                  id: 'dep-auto-1',
                  status: 'live',
                  trigger: 'auto_deploy',
                  commit: { id: SHA_A },
                },
              },
              {
                deploy: {
                  id: 'dep-rb-2',
                  status: 'live',
                  trigger: 'rollback',
                  commit: { id: SHA_B },
                },
              },
            ]),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith('/deploys/dep-auto-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'dep-auto-1',
              status: 'live',
              trigger: 'auto_deploy',
              commit: { id: SHA_A },
              serviceId: 'srv-api',
              finishedAt: '2026-12-29T14:10:00Z',
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith('/deploys/dep-rb-2')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'dep-rb-2',
              status: 'live',
              trigger: 'rollback',
              commit: { id: SHA_B },
              serviceId: 'srv-api',
              finishedAt: '2026-12-29T14:20:00Z',
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    };

    const pagesFetch: typeof fetch = (input) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes('/deployments?')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              result: [
                {
                  id: 'pg-prod-1',
                  environment: 'production',
                  deployment_trigger: {
                    type: 'github:push',
                    metadata: { commit_hash: SHA_B },
                  },
                  latest_stage: { name: 'deploy', status: 'success' },
                },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith('/deployments/pg-prod-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              result: {
                id: 'pg-prod-1',
                project_name: 'neuton-front',
                environment: 'production',
                is_skipped: false,
                deployment_trigger: {
                  type: 'github:push',
                  metadata: { commit_hash: SHA_B },
                },
                latest_stage: {
                  name: 'deploy',
                  status: 'success',
                  ended_on: '2026-12-29T14:25:00Z',
                },
              },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith('/pages/projects/neuton-front')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              result: {
                name: 'neuton-front',
                canonical_deployment: {
                  id: 'pg-prod-1',
                  environment: 'production',
                  deployment_trigger: { metadata: { commit_hash: SHA_B } },
                },
              },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    };

    const dedupe = await openReleaseDedupeStore();
    const publisher = createOtlpReleasePublisher({
      endpoint: collector.endpoint,
      authorizationHeader: OTLP_AUTH,
    });
    const deps = {
      render: {
        config: {
          targets: [
            {
              serviceId: 'srv-api',
              environment: 'production' as const,
              services: ['neuton-api' as const, 'neuton-worker' as const],
            },
          ],
        },
        options: { apiKey: RENDER_KEY, fetchImpl: renderFetch },
      },
      pages: {
        config: {
          targets: [
            {
              accountId: 'acc-1',
              projectName: 'neuton-front',
              pagesEnvironment: 'production' as const,
              environment: 'production' as const,
              service: 'neuton-front' as const,
            },
          ],
        },
        options: { apiToken: PAGES_TOKEN, fetchImpl: pagesFetch },
      },
      publisher,
      dedupe,
    };

    const first = await reconcileHostReleases(deps);
    // 2 Render deploys * 2 colocated services + 1 Pages deploy = 5 markers.
    assert.equal(first.inspected, 3);
    assert.equal(first.verified, 5);
    assert.equal(first.published, 5);
    assert.equal(first.duplicates, 0);
    assert.equal(collector.requests.length, 5);

    // Repeating reconciliation deduplicates all 5.
    const second = await reconcileHostReleases(deps);
    assert.equal(second.published, 0);
    assert.equal(second.duplicates, 5);
    assert.equal(collector.requests.length, 5);

    // Direct trigger for the same Render rollback also deduplicates.
    const direct = await executeReleaseMarkerRun(
      {
        platform: 'render',
        request: {
          serviceId: 'srv-api',
          deployId: 'dep-rb-2',
          expectedVersion: SHA_B,
          expectedAction: 'rollback',
        },
      },
      deps,
    );
    assert.equal(direct.verification.outcome, 'verified');
    assert.ok(direct.publish);
    assert.equal(direct.publish.duplicates, 2);
    assert.equal(direct.publish.published, 0);
    assert.ok(!JSON.stringify(direct).includes(RENDER_KEY));
  } finally {
    await collector.close();
  }
});

test('workflow file enforces least privilege, separate secret scopes, schedule and best-effort delivery', async () => {
  const workflowPath = resolve(
    process.cwd(),
    '.github/workflows/observability-release.yml',
  );
  const content = await readFile(workflowPath, 'utf8');
  assert.match(content, /workflow_dispatch:/);
  assert.match(content, /schedule:/);
  assert.match(content, /contents:\s*read/);
  assert.match(content, /continue-on-error:\s*true/);
  assert.match(content, /secrets\.RENDER_API_KEY/);
  assert.match(content, /secrets\.CLOUDFLARE_PAGES_API_TOKEN/);
  assert.match(content, /secrets\.GRAFANA_OTLP_AUTH_HEADER/);
  assert.match(content, /ops\/observability\/releases\/run\.ts/);
});
