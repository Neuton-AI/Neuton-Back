import './support/testEnv.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import {
  createVerifiedRelease,
  normalizeFullRevision,
  normalizeReleaseTimestamp,
  pendingReleaseResult,
  ReleaseContractError,
  type ReleasePendingReason,
  type ReleaseRejectionReason,
  type ReleaseVerificationResult,
  rejectedReleaseResult,
  releaseDedupeKey,
  type VerifiedRelease,
  verifiedReleaseResult,
} from '../ops/observability/releases/contract.js';
import {
  createRenderReleaseVerifier,
  parseRenderReleaseConfig,
  RENDER_POLL_DEADLINE_MS,
  RENDER_POLL_INTERVAL_MS,
  RENDER_REQUEST_TIMEOUT_MS,
  type RenderDeploymentRequest,
  type RenderFetch,
  type RenderReleaseConfig,
  RenderReleaseConfigError,
  type RenderVerifierOptions,
} from '../ops/observability/releases/render.js';
import { validateEvent } from '../src/lib/logger/validate.js';

const FULL_SHA = '2030306d2709eb1d435b61a5436b5cdc9153772d';
const OTHER_SHA = '8f8c8e335a418c0f926106668c0a1e3fd6270ea5';
const DEPLOY_ID = 'dep-api-1';
const TOKEN = 'synthetic-render-token';

const API_CONFIG: RenderReleaseConfig = {
  targets: [
    {
      serviceId: 'srv-api-test',
      environment: 'production',
      services: ['neuton-api'],
    },
  ],
};

const WORKER_CONFIG: RenderReleaseConfig = {
  targets: [
    {
      serviceId: 'srv-worker-test',
      environment: 'staging',
      services: ['neuton-worker'],
    },
  ],
};

const COLOCATED_CONFIG: RenderReleaseConfig = {
  targets: [
    {
      serviceId: 'srv-colocated-test',
      environment: 'production',
      services: ['neuton-api', 'neuton-worker'],
    },
  ],
};

function apiRequest(
  overrides: Partial<RenderDeploymentRequest> = {},
): RenderDeploymentRequest {
  return {
    serviceId: 'srv-api-test',
    deployId: DEPLOY_ID,
    expectedVersion: FULL_SHA,
    ...overrides,
  };
}

function deployRecord(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: DEPLOY_ID,
    status: 'live',
    trigger: 'auto_deploy',
    commit: { id: FULL_SHA, message: 'synthetic commit' },
    createdAt: '2026-12-29T14:20:00Z',
    startedAt: '2026-12-29T14:20:05Z',
    finishedAt: '2026-12-29T14:32:00Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly sleeps: readonly number[];
  readonly elapsed: () => number;
}

function createFakeClock(): FakeClock {
  let current = 0;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: (ms: number) => {
      sleeps.push(ms);
      current += ms;
      return Promise.resolve();
    },
    sleeps,
    elapsed: () => current,
  };
}

interface CapturedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly accept: string | null;
  readonly redirect: RequestInit['redirect'];
  readonly signal: AbortSignal | null | undefined;
}

type FetchHandler = (
  url: URL,
  init: RequestInit,
  attempt: number,
) => Response | Promise<Response>;

function recordingFetch(handler: FetchHandler) {
  const requests: CapturedRequest[] = [];
  const fetchImpl: RenderFetch = (url, init) => {
    requests.push({
      url: url.toString(),
      method: init.method,
      authorization: new Headers(init.headers).get('authorization'),
      accept: new Headers(init.headers).get('accept'),
      redirect: init.redirect,
      signal: init.signal,
    });
    return Promise.resolve(handler(url, init, requests.length));
  };
  return { fetchImpl, requests };
}

function verifierOptions(
  fetchImpl: RenderFetch,
  overrides: Partial<RenderVerifierOptions> = {},
): RenderVerifierOptions {
  return {
    apiKey: TOKEN,
    apiBaseUrl: 'https://api.render.com/v1/',
    fetchImpl,
    requestTimeoutMs: 50,
    pollIntervalMs: 10,
    deadlineMs: 1_000,
    ...overrides,
  };
}

function expectVerified(
  result: ReleaseVerificationResult,
): readonly VerifiedRelease[] {
  if (result.outcome !== 'verified') {
    throw new Error(`expected verified result, got ${result.outcome}`);
  }
  return result.releases;
}

function expectRejected(
  result: ReleaseVerificationResult,
  reason: ReleaseRejectionReason,
): void {
  assert.deepEqual(result, rejectedReleaseResult(reason));
}

function expectPending(
  result: ReleaseVerificationResult,
  reason: ReleasePendingReason,
): void {
  assert.deepEqual(result, pendingReleaseResult(reason));
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

test('normalizes only full 40-character revisions and UTC timestamps', () => {
  assert.equal(normalizeFullRevision(FULL_SHA.toUpperCase()), FULL_SHA);
  assert.equal(normalizeFullRevision(` ${FULL_SHA} `), FULL_SHA);
  for (const invalid of [
    FULL_SHA.slice(0, 7),
    FULL_SHA.slice(0, 12),
    FULL_SHA.slice(0, 39),
    `${FULL_SHA}0`,
    'g'.repeat(40),
    'main',
    '',
    null,
    undefined,
    123,
  ]) {
    assert.equal(normalizeFullRevision(invalid), undefined);
  }
  assert.equal(
    normalizeReleaseTimestamp('2026-12-29T16:32:00+02:00'),
    '2026-12-29T14:32:00.000Z',
  );
  assert.equal(
    normalizeReleaseTimestamp('2026-12-29T14:32:00.123456Z'),
    '2026-12-29T14:32:00.123Z',
  );
  for (const invalid of [
    '2026-02-30T00:00:00Z',
    '2026-12-29 14:32:00Z',
    '2026-12-29T14:32:00',
    '2026-12-29T24:00:00Z',
    'yesterday',
    '',
    null,
    undefined,
  ]) {
    assert.equal(normalizeReleaseTimestamp(invalid), undefined);
  }
});

test('builds sanitized verified markers compatible with the release event contract', () => {
  const release = createVerifiedRelease({
    event: 'deployment_succeeded',
    platform: 'render',
    environment: 'production',
    service: 'neuton-api',
    version: FULL_SHA,
    deploymentId: DEPLOY_ID,
    action: 'deploy',
    timestamp: '2026-12-29T14:32:00.000Z',
  });
  assert.equal(
    releaseDedupeKey(release),
    `render/production/neuton-api/${DEPLOY_ID}`,
  );
  const mapped = validateEvent(
    {
      timestamp: release.timestamp,
      level: 'info',
      event: release.event,
      deploymentId: release.deploymentId,
      action: release.action,
      platform: release.platform,
    },
    {
      service: release.service,
      environment: release.environment,
      version: release.version,
      entryPoint: 'release',
    },
  );
  assert.equal(mapped.ok, true);
  const redeploy = createVerifiedRelease({
    ...release,
    deploymentId: 'dep-api-2',
  });
  const colocated = createVerifiedRelease({
    ...release,
    service: 'neuton-worker',
  });
  assert.notEqual(releaseDedupeKey(release), releaseDedupeKey(redeploy));
  assert.notEqual(releaseDedupeKey(release), releaseDedupeKey(colocated));
  assert.equal(
    releaseDedupeKey({
      platform: 'render',
      environment: 'production',
      service: 'neuton-api',
      deploymentId: DEPLOY_ID,
    }),
    releaseDedupeKey(release),
  );
  assert.throws(
    () => createVerifiedRelease({ ...release, version: FULL_SHA.slice(0, 12) }),
    ReleaseContractError,
  );
  assert.throws(
    () => createVerifiedRelease({ ...release, deploymentId: 'dep/api' }),
    ReleaseContractError,
  );
  assert.throws(
    () =>
      createVerifiedRelease({ ...release, timestamp: '2026-12-29 14:32:00' }),
    ReleaseContractError,
  );
  assert.throws(() => verifiedReleaseResult([]), ReleaseContractError);
  assert.throws(
    () => verifiedReleaseResult([release, release]),
    ReleaseContractError,
  );
});

test('parses unambiguous Render service targets and rejects invalid configurations', () => {
  const parsed = parseRenderReleaseConfig({
    targets: [
      {
        serviceId: 'srv-api-test',
        environment: 'production',
        services: ['neuton-api'],
      },
      {
        serviceId: 'srv-worker-test',
        environment: 'staging',
        services: ['neuton-worker'],
      },
      {
        serviceId: 'srv-colocated-test',
        environment: 'preview',
        services: ['neuton-api', 'neuton-worker'],
      },
    ],
  });
  assert.equal(parsed.targets.length, 3);
  assert.deepEqual(parsed.targets[2], {
    serviceId: 'srv-colocated-test',
    environment: 'preview',
    services: ['neuton-api', 'neuton-worker'],
  });
  const invalidInputs: readonly unknown[] = [
    null,
    {},
    { targets: [] },
    {
      targets: [
        {
          serviceId: 'srv-a',
          environment: 'sandbox',
          services: ['neuton-api'],
        },
      ],
    },
    {
      targets: [
        { serviceId: 'srv-a', environment: 'production', services: [] },
      ],
    },
    {
      targets: [
        {
          serviceId: '../srv-a',
          environment: 'production',
          services: ['neuton-api'],
        },
      ],
    },
    {
      targets: [
        {
          serviceId: 'srv-a',
          environment: 'production',
          services: ['neuton-api'],
          extra: true,
        },
      ],
    },
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => parseRenderReleaseConfig(input),
      RenderReleaseConfigError,
    );
  }
  const semanticInvalid: readonly {
    readonly input: unknown;
    readonly issues: readonly string[];
  }[] = [
    {
      input: {
        targets: [
          {
            serviceId: 'srv-a',
            environment: 'production',
            services: ['neuton-front'],
          },
        ],
      },
      issues: ['frontend_service_on_render'],
    },
    {
      input: {
        targets: [
          {
            serviceId: 'srv-a',
            environment: 'production',
            services: ['neuton-api'],
          },
          {
            serviceId: 'srv-a',
            environment: 'production',
            services: ['neuton-worker'],
          },
        ],
      },
      issues: ['duplicate_service_id'],
    },
    {
      input: {
        targets: [
          {
            serviceId: 'srv-a',
            environment: 'production',
            services: ['neuton-api'],
          },
          {
            serviceId: 'srv-b',
            environment: 'production',
            services: ['neuton-api'],
          },
        ],
      },
      issues: ['duplicate_service_target'],
    },
    {
      input: {
        targets: [
          {
            serviceId: 'srv-a',
            environment: 'production',
            services: ['neuton-api', 'neuton-api'],
          },
        ],
      },
      issues: ['duplicate_service', 'duplicate_service_target'],
    },
  ];
  for (const testCase of semanticInvalid) {
    let caught: unknown;
    try {
      parseRenderReleaseConfig(testCase.input);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RenderReleaseConfigError);
    assert.deepEqual(caught.issues, testCase.issues);
  }
});

test('rejects unsafe Render base URLs and invalid poll limits at creation', () => {
  assert.equal(RENDER_REQUEST_TIMEOUT_MS, 5_000);
  assert.equal(RENDER_POLL_INTERVAL_MS, 5_000);
  assert.equal(RENDER_POLL_DEADLINE_MS, 120_000);
  const { fetchImpl } = recordingFetch(() => jsonResponse(deployRecord()));
  const base = verifierOptions(fetchImpl);
  for (const apiBaseUrl of [
    'http://api.render.com/v1/',
    'https://user:password@api.render.com/v1/',
    'https://api.render.com/v1/?token=secret',
    'not-a-url',
  ]) {
    assert.throws(
      () => createRenderReleaseVerifier(API_CONFIG, { ...base, apiBaseUrl }),
      RenderReleaseConfigError,
    );
  }
  assert.doesNotThrow(() =>
    createRenderReleaseVerifier(API_CONFIG, {
      ...base,
      apiBaseUrl: 'http://127.0.0.1:4318/v1',
    }),
  );
  const invalidLimits: readonly Partial<RenderVerifierOptions>[] = [
    { requestTimeoutMs: 0 },
    { requestTimeoutMs: -5 },
    { requestTimeoutMs: 1.5 },
    { pollIntervalMs: 0 },
    { deadlineMs: 0 },
    { deadlineMs: Number.NaN },
  ];
  for (const overrides of invalidLimits) {
    assert.throws(
      () => createRenderReleaseVerifier(API_CONFIG, { ...base, ...overrides }),
      RenderReleaseConfigError,
    );
  }
});

test('verifies a live production deploy through the authenticated loopback Render API', async () => {
  const hits: {
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly authorization: string | undefined;
  }[] = [];
  const server = createServer((request, response) => {
    hits.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(deployRecord()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const verifier = createRenderReleaseVerifier(API_CONFIG, {
      apiKey: TOKEN,
      apiBaseUrl: `http://127.0.0.1:${address.port}/v1`,
      requestTimeoutMs: 1_000,
      pollIntervalMs: 10,
      deadlineMs: 2_000,
    });
    const result = await verifier.verifyDeployment(apiRequest());
    const releases = expectVerified(result);
    assert.deepEqual(releases, [
      {
        event: 'deployment_succeeded',
        platform: 'render',
        environment: 'production',
        service: 'neuton-api',
        version: FULL_SHA,
        deploymentId: DEPLOY_ID,
        action: 'deploy',
        timestamp: '2026-12-29T14:32:00.000Z',
      },
    ]);
    assert.deepEqual(hits, [
      {
        method: 'GET',
        url: '/v1/services/srv-api-test/deploys/dep-api-1',
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  } finally {
    await closeServer(server);
  }
});

test('verifies separate worker deploys for every approved initiation trigger', async () => {
  for (const trigger of [
    'auto_deploy',
    'deploy_hook',
    'api',
    'dashboard',
    'manual',
  ]) {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(
        deployRecord({
          id: 'dep-worker-1',
          trigger,
          commit: { id: FULL_SHA },
        }),
      ),
    );
    const verifier = createRenderReleaseVerifier(
      WORKER_CONFIG,
      verifierOptions(fetchImpl),
    );
    const result = await verifier.verifyDeployment({
      serviceId: 'srv-worker-test',
      deployId: 'dep-worker-1',
      expectedVersion: FULL_SHA,
      expectedEnvironment: 'staging',
      expectedService: 'neuton-worker',
      expectedAction: 'deploy',
    });
    const releases = expectVerified(result);
    assert.equal(releases.length, 1);
    const [release] = releases;
    assert.ok(release);
    assert.equal(release.service, 'neuton-worker');
    assert.equal(release.environment, 'staging');
    assert.equal(release.action, 'deploy');
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.method, 'GET');
    assert.equal(request.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.accept, 'application/json');
    assert.equal(request.redirect, 'error');
    assert.equal(
      request.url,
      'https://api.render.com/v1/services/srv-worker-test/deploys/dep-worker-1',
    );
  }
});

test('emits one verified release per colocated service from one deploy', async () => {
  const { fetchImpl, requests } = recordingFetch(() =>
    jsonResponse(
      deployRecord({
        id: 'dep-colocated-1',
        serviceId: 'srv-colocated-test',
        service: { id: 'srv-colocated-test' },
        trigger: 'deploy_hook',
      }),
    ),
  );
  const verifier = createRenderReleaseVerifier(
    COLOCATED_CONFIG,
    verifierOptions(fetchImpl),
  );
  const result = await verifier.verifyDeployment({
    serviceId: 'srv-colocated-test',
    deployId: 'dep-colocated-1',
    expectedVersion: FULL_SHA,
    expectedEnvironment: 'production',
    expectedService: 'neuton-api',
  });
  const releases = expectVerified(result);
  assert.deepEqual(
    releases.map((release) => release.service),
    ['neuton-api', 'neuton-worker'],
  );
  for (const release of releases) {
    assert.equal(release.deploymentId, 'dep-colocated-1');
    assert.equal(release.version, FULL_SHA);
    assert.equal(release.timestamp, '2026-12-29T14:32:00.000Z');
    assert.equal(release.environment, 'production');
    assert.equal(release.action, 'deploy');
    assert.equal(release.platform, 'render');
  }
  assert.equal(
    new Set(releases.map((release) => releaseDedupeKey(release))).size,
    2,
  );
  assert.equal(releases[0]?.timestamp, releases[1]?.timestamp);
  assert.equal(requests.length, 1);
});

test('verifies rollbacks with the restored revision and rejects action mismatches', async () => {
  const rollbackId = 'dep-rollback-2';
  let record = deployRecord({
    id: rollbackId,
    trigger: 'rollback',
    finishedAt: '2026-12-29T14:45:00+00:00',
  });
  const { fetchImpl, requests } = recordingFetch(() => jsonResponse(record));
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(fetchImpl),
  );
  const rollback = await verifier.verifyDeployment(
    apiRequest({ deployId: rollbackId, expectedAction: 'rollback' }),
  );
  const releases = expectVerified(rollback);
  assert.equal(releases.length, 1);
  const release = releases[0];
  assert.ok(release);
  assert.equal(release.action, 'rollback');
  assert.equal(release.version, FULL_SHA);
  assert.equal(release.deploymentId, rollbackId);
  assert.equal(release.timestamp, '2026-12-29T14:45:00.000Z');
  assert.equal(
    releaseDedupeKey(release),
    `render/production/neuton-api/${rollbackId}`,
  );
  const inferred = await verifier.verifyDeployment(
    apiRequest({ deployId: rollbackId }),
  );
  assert.equal(expectVerified(inferred)[0]?.action, 'rollback');
  expectRejected(
    await verifier.verifyDeployment(
      apiRequest({ deployId: rollbackId, expectedAction: 'deploy' }),
    ),
    'mismatched_action',
  );
  record = deployRecord();
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ expectedAction: 'rollback' })),
    'mismatched_action',
  );
  assert.equal(requests.length, 4);
});

test('rejects terminal failures, unknown statuses, mismatched identity and unverified records', async () => {
  for (const status of [
    'failed',
    'build_failed',
    'update_failed',
    'pre_deploy_failed',
    'canceled',
    'deactivated',
  ]) {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(deployRecord({ status, finishedAt: null })),
    );
    const verifier = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(
      await verifier.verifyDeployment(apiRequest()),
      'deployment_failed',
    );
    assert.equal(requests.length, 1);
  }
  const cases: readonly {
    readonly record: unknown;
    readonly reason: ReleaseRejectionReason;
  }[] = [
    { record: deployRecord({ status: 'paused' }), reason: 'unverified_status' },
    {
      record: deployRecord({ trigger: 'restart' }),
      reason: 'unverified_trigger',
    },
    {
      record: deployRecord({ trigger: 'reboot' }),
      reason: 'unverified_trigger',
    },
    {
      record: deployRecord({ id: 'dep-other' }),
      reason: 'mismatched_deployment',
    },
    {
      record: deployRecord({ serviceId: 'srv-other' }),
      reason: 'mismatched_target',
    },
    {
      record: deployRecord({ service: { id: 'srv-other' } }),
      reason: 'mismatched_target',
    },
    {
      record: deployRecord({ serviceId: null, service: { id: 'srv-other' } }),
      reason: 'mismatched_target',
    },
    {
      record: deployRecord({ commit: { id: OTHER_SHA } }),
      reason: 'mismatched_revision',
    },
    {
      record: deployRecord({ commit: { id: FULL_SHA.slice(0, 12) } }),
      reason: 'mismatched_revision',
    },
    {
      record: deployRecord({ commit: null }),
      reason: 'mismatched_revision',
    },
    {
      record: deployRecord({ commit: {} }),
      reason: 'mismatched_revision',
    },
    {
      record: deployRecord({ finishedAt: null }),
      reason: 'invalid_completion_time',
    },
    {
      record: deployRecord({ finishedAt: undefined }),
      reason: 'invalid_completion_time',
    },
    {
      record: deployRecord({ finishedAt: 'yesterday' }),
      reason: 'invalid_completion_time',
    },
    {
      record: deployRecord({ finishedAt: '2026-12-29T14:19:59Z' }),
      reason: 'invalid_completion_time',
    },
    {
      record: deployRecord({ createdAt: 'not-a-time' }),
      reason: 'invalid_record',
    },
    {
      record: {
        id: DEPLOY_ID,
        status: 'live',
        trigger: 'auto_deploy',
        commit: { id: FULL_SHA },
      },
      reason: 'invalid_completion_time',
    },
    {
      record: { id: DEPLOY_ID, status: 'live' },
      reason: 'invalid_record',
    },
  ];
  for (const testCase of cases) {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(testCase.record),
    );
    const verifier = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(
      await verifier.verifyDeployment(apiRequest()),
      testCase.reason,
    );
    assert.equal(requests.length, 1);
  }
  const nonJson = recordingFetch(
    () => new Response('<html>synthetic</html>', { status: 200 }),
  );
  expectRejected(
    await createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(nonJson.fetchImpl),
    ).verifyDeployment(apiRequest()),
    'invalid_record',
  );
  const oversized = recordingFetch(
    () => new Response('x'.repeat(65_537), { status: 200 }),
  );
  expectRejected(
    await createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(oversized.fetchImpl),
    ).verifyDeployment(apiRequest()),
    'invalid_record',
  );
});

test('rejects invalid requests, wrong targets and missing credentials without contacting Render', async () => {
  const { fetchImpl, requests } = recordingFetch(() => {
    throw new Error('fetch must not be called');
  });
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(fetchImpl),
  );
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ serviceId: 'srv-unknown' })),
    'mismatched_target',
  );
  expectRejected(
    await verifier.verifyDeployment(
      apiRequest({ expectedEnvironment: 'preview' }),
    ),
    'mismatched_target',
  );
  expectRejected(
    await verifier.verifyDeployment(
      apiRequest({ expectedService: 'neuton-worker' }),
    ),
    'mismatched_target',
  );
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ deployId: '../dep-api-1' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ deployId: '' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ serviceId: 'bad/service' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(
      apiRequest({ expectedVersion: FULL_SHA.slice(0, 7) }),
    ),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(apiRequest({ expectedVersion: 'main' })),
    'invalid_request',
  );
  assert.equal(requests.length, 0);
  for (const apiKey of ['', 'bad token', 'bad\ntoken', 'x'.repeat(513)]) {
    const unauthenticated = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl, { apiKey }),
    );
    expectRejected(
      await unauthenticated.verifyDeployment(apiRequest()),
      'invalid_credentials',
    );
  }
  assert.equal(requests.length, 0);
});

test('rejects authentication failures and non-retryable host errors immediately', async () => {
  const cases: readonly (readonly [number, ReleaseRejectionReason])[] = [
    [401, 'authentication_failed'],
    [403, 'authentication_failed'],
    [400, 'host_rejected'],
    [422, 'host_rejected'],
  ];
  for (const [status, reason] of cases) {
    const { fetchImpl, requests } = recordingFetch(
      () => new Response('synthetic error', { status }),
    );
    const verifier = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(await verifier.verifyDeployment(apiRequest()), reason);
    assert.equal(requests.length, 1);
  }
});

test('polls non-terminal deployments until verified and keeps the host completion time', async () => {
  const clock = createFakeClock();
  const statuses = ['created', 'update_in_progress', 'live'];
  const { fetchImpl, requests } = recordingFetch((_url, _init, attempt) => {
    const status = statuses[attempt - 1] ?? 'live';
    return jsonResponse(
      deployRecord({
        status,
        finishedAt: status === 'live' ? '2026-12-29T14:32:00Z' : null,
      }),
    );
  });
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(fetchImpl, {
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 100,
      deadlineMs: 1_000,
    }),
  );
  const releases = expectVerified(
    await verifier.verifyDeployment(apiRequest()),
  );
  assert.equal(releases[0]?.timestamp, '2026-12-29T14:32:00.000Z');
  assert.equal(requests.length, 3);
  assert.deepEqual(clock.sleeps, [100, 100]);
  assert.equal(clock.elapsed(), 200);
});

test('returns pending incomplete when a deployment stays non-terminal through the deadline', async () => {
  for (const status of [
    'created',
    'build_in_progress',
    'update_in_progress',
    'pre_deploy_in_progress',
  ]) {
    const clock = createFakeClock();
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(deployRecord({ status, finishedAt: null })),
    );
    const verifier = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl, {
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 100,
        deadlineMs: 250,
      }),
    );
    expectPending(await verifier.verifyDeployment(apiRequest()), 'incomplete');
    assert.equal(requests.length, 3);
    assert.deepEqual(clock.sleeps, [100, 100, 50]);
    assert.equal(clock.elapsed(), 250);
  }
});

test('returns pending timeout when Render stops responding within the request deadline', async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const fetchImpl: RenderFetch = (_url, init) => {
    signals.push(init.signal);
    return new Promise<Response>(() => undefined);
  };
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(fetchImpl, {
      requestTimeoutMs: 15,
      pollIntervalMs: 5,
      deadlineMs: 50,
    }),
  );
  const started = performance.now();
  const result = await verifier.verifyDeployment(apiRequest());
  const elapsed = performance.now() - started;
  expectPending(result, 'timeout');
  assert.ok(signals.length >= 1);
  assert.ok(elapsed < 2_000, `timeout took ${elapsed}ms`);
  assert.ok(signals.every((signal) => signal?.aborted === true));
});

test('returns pending unavailable after retryable host failures through the deadline', async () => {
  for (const status of [404, 408, 429, 500, 503]) {
    const clock = createFakeClock();
    const { fetchImpl, requests } = recordingFetch(
      () => new Response('synthetic error', { status }),
    );
    const verifier = createRenderReleaseVerifier(
      API_CONFIG,
      verifierOptions(fetchImpl, {
        now: clock.now,
        sleep: clock.sleep,
        pollIntervalMs: 40,
        deadlineMs: 100,
      }),
    );
    expectPending(await verifier.verifyDeployment(apiRequest()), 'unavailable');
    assert.equal(requests.length, 3);
    assert.deepEqual(clock.sleeps, [40, 40, 20]);
  }
  const clock = createFakeClock();
  const networkFailure: RenderFetch = () =>
    Promise.reject(new Error('synthetic network failure'));
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(networkFailure, {
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 40,
      deadlineMs: 100,
    }),
  );
  expectPending(await verifier.verifyDeployment(apiRequest()), 'unavailable');
  assert.deepEqual(clock.sleeps, [40, 40, 20]);
});

test('retries transient network and retryable HTTP failures before verifying', async () => {
  const clock = createFakeClock();
  let attempt = 0;
  const fetchImpl: RenderFetch = () => {
    attempt += 1;
    if (attempt === 1) {
      return Promise.reject(new Error('synthetic network failure'));
    }
    if (attempt === 2) {
      return Promise.resolve(new Response('busy', { status: 503 }));
    }
    if (attempt === 3) {
      return Promise.resolve(new Response('slow down', { status: 429 }));
    }
    return Promise.resolve(
      jsonResponse(deployRecord({ finishedAt: '2026-12-29T14:40:00Z' })),
    );
  };
  const verifier = createRenderReleaseVerifier(
    API_CONFIG,
    verifierOptions(fetchImpl, {
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 25,
      deadlineMs: 1_000,
    }),
  );
  const releases = expectVerified(
    await verifier.verifyDeployment(apiRequest()),
  );
  assert.equal(releases[0]?.timestamp, '2026-12-29T14:40:00.000Z');
  assert.equal(attempt, 4);
  assert.deepEqual(clock.sleeps, [25, 25, 25]);
});

test('rejects redirects without forwarding the bearer credential', async () => {
  const clock = createFakeClock();
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? '/');
    if (request.url === '/redirected') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(deployRecord()));
      return;
    }
    response.writeHead(302, { location: '/redirected' });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const verifier = createRenderReleaseVerifier(API_CONFIG, {
      apiKey: TOKEN,
      apiBaseUrl: `http://127.0.0.1:${address.port}/v1/`,
      requestTimeoutMs: 5_000,
      pollIntervalMs: 5_000,
      deadlineMs: 5_000,
      now: clock.now,
      sleep: clock.sleep,
    });
    expectPending(await verifier.verifyDeployment(apiRequest()), 'unavailable');
    assert.ok(hits.length >= 1);
    assert.ok(hits.every((path) => path.startsWith('/v1/services/')));
    assert.ok(!hits.includes('/redirected'));
  } finally {
    await closeServer(server);
  }
});
