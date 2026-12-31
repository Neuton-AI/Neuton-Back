import './support/testEnv.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import {
  pendingReleaseResult,
  type ReleasePendingReason,
  type ReleaseRejectionReason,
  type ReleaseVerificationResult,
  rejectedReleaseResult,
  releaseDedupeKey,
  type VerifiedRelease,
} from '../ops/observability/releases/contract.js';
import {
  createPagesReleaseVerifier,
  PAGES_POLL_DEADLINE_MS,
  PAGES_POLL_INTERVAL_MS,
  PAGES_REQUEST_TIMEOUT_MS,
  type PagesDeploymentRequest,
  type PagesFetch,
  type PagesReleaseConfig,
  PagesReleaseConfigError,
  type PagesVerifierOptions,
  parsePagesReleaseConfig,
} from '../ops/observability/releases/pages.js';
import { validateEvent } from '../src/lib/logger/validate.js';

const FRONT_SHA = 'b4cc74bc9505bbe5d1aaccc97a9cc05b9c0778a0';
const OTHER_SHA = '5ed1ec82f4a39dbe198cc6b732800fdba91eb4cb';
const ACCOUNT_ID = 'acct-pages-test';
const PROD_PROJECT = 'neuton-prod';
const PREVIEW_PROJECT = 'neuton-front';
const DEPLOY_ID = '925fa7bc-7e73-4f6b-98db-80dccc31e8c6';
const REDEPLOY_ID = 'ed0bc73e-3cdd-4e68-9875-177eaaeae20c';
const TOKEN = 'synthetic-cloudflare-pages-token';

const PROD_CONFIG: PagesReleaseConfig = {
  targets: [
    {
      accountId: ACCOUNT_ID,
      projectName: PROD_PROJECT,
      pagesEnvironment: 'production',
      environment: 'production',
      service: 'neuton-front',
    },
  ],
};

const DUAL_CONFIG: PagesReleaseConfig = {
  targets: [
    {
      accountId: ACCOUNT_ID,
      projectName: PROD_PROJECT,
      pagesEnvironment: 'production',
      environment: 'production',
      service: 'neuton-front',
    },
    {
      accountId: ACCOUNT_ID,
      projectName: PREVIEW_PROJECT,
      pagesEnvironment: 'preview',
      environment: 'preview',
      service: 'neuton-front',
    },
  ],
};

function prodRequest(
  overrides: Partial<PagesDeploymentRequest> = {},
): PagesDeploymentRequest {
  return {
    accountId: ACCOUNT_ID,
    projectName: PROD_PROJECT,
    deploymentId: DEPLOY_ID,
    expectedVersion: FRONT_SHA,
    embeddedVersion: FRONT_SHA,
    ...overrides,
  };
}

function deploymentEnvelope(
  resultOverrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    success: true,
    errors: [],
    messages: [],
    result: {
      id: DEPLOY_ID,
      project_name: PROD_PROJECT,
      environment: 'production',
      is_skipped: false,
      created_on: '2026-12-29T14:20:00.000000Z',
      modified_on: '2026-12-29T14:59:59.000000Z',
      env_vars: { SECRET_BINDING: { value: 'must-not-leak' } },
      deployment_trigger: {
        type: 'github:push',
        metadata: {
          branch: 'main',
          commit_hash: FRONT_SHA,
          commit_message: 'synthetic frontend commit',
        },
      },
      latest_stage: {
        name: 'deploy',
        status: 'success',
        started_on: '2026-12-29T14:31:40.000000Z',
        ended_on: '2026-12-29T14:32:00.000000Z',
      },
      ...resultOverrides,
    },
    ...envelopeOverrides,
  };
}

function projectEnvelope(
  resultOverrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    success: true,
    errors: [],
    messages: [],
    result: {
      name: PROD_PROJECT,
      canonical_deployment: {
        id: DEPLOY_ID,
        environment: 'production',
        deployment_trigger: {
          metadata: {
            commit_hash: FRONT_SHA,
          },
        },
      },
      ...resultOverrides,
    },
    ...envelopeOverrides,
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
  const fetchImpl: PagesFetch = (url, init) => {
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
  fetchImpl: PagesFetch,
  overrides: Partial<PagesVerifierOptions> = {},
): PagesVerifierOptions {
  return {
    apiToken: TOKEN,
    apiBaseUrl: 'https://api.cloudflare.com/client/v4/',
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

test('parses unambiguous Pages targets and rejects invalid or cross-environment configs', () => {
  const parsed = parsePagesReleaseConfig({
    targets: [
      {
        accountId: ACCOUNT_ID,
        projectName: PROD_PROJECT,
        pagesEnvironment: 'production',
        environment: 'production',
        service: 'neuton-front',
      },
      {
        accountId: ACCOUNT_ID,
        projectName: PROD_PROJECT,
        pagesEnvironment: 'preview',
        environment: 'preview',
        service: 'neuton-front',
      },
    ],
  });
  assert.equal(parsed.targets.length, 2);

  const invalidInputs: readonly unknown[] = [
    null,
    {},
    { targets: [] },
    {
      targets: [
        {
          accountId: '../acct',
          projectName: PROD_PROJECT,
          pagesEnvironment: 'production',
          environment: 'production',
          service: 'neuton-front',
        },
      ],
    },
    {
      targets: [
        {
          accountId: ACCOUNT_ID,
          projectName: 'UpperCase',
          pagesEnvironment: 'production',
          environment: 'production',
          service: 'neuton-front',
        },
      ],
    },
    {
      targets: [
        {
          accountId: ACCOUNT_ID,
          projectName: PROD_PROJECT,
          pagesEnvironment: 'staging',
          environment: 'staging',
          service: 'neuton-front',
        },
      ],
    },
    {
      targets: [
        {
          accountId: ACCOUNT_ID,
          projectName: PROD_PROJECT,
          pagesEnvironment: 'production',
          environment: 'production',
          service: 'neuton-front',
          extra: true,
        },
      ],
    },
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => parsePagesReleaseConfig(input),
      PagesReleaseConfigError,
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
            accountId: ACCOUNT_ID,
            projectName: PROD_PROJECT,
            pagesEnvironment: 'production',
            environment: 'production',
            service: 'neuton-api',
          },
        ],
      },
      issues: ['non_frontend_service_on_pages'],
    },
    {
      input: {
        targets: [
          {
            accountId: ACCOUNT_ID,
            projectName: PREVIEW_PROJECT,
            pagesEnvironment: 'preview',
            environment: 'production',
            service: 'neuton-front',
          },
        ],
      },
      issues: ['preview_mapped_to_production'],
    },
    {
      input: {
        targets: [
          {
            accountId: ACCOUNT_ID,
            projectName: PROD_PROJECT,
            pagesEnvironment: 'production',
            environment: 'preview',
            service: 'neuton-front',
          },
        ],
      },
      issues: ['production_mapped_to_preview'],
    },
    {
      input: {
        targets: [
          {
            accountId: ACCOUNT_ID,
            projectName: PROD_PROJECT,
            pagesEnvironment: 'production',
            environment: 'production',
            service: 'neuton-front',
          },
          {
            accountId: ACCOUNT_ID,
            projectName: PROD_PROJECT,
            pagesEnvironment: 'production',
            environment: 'staging',
            service: 'neuton-front',
          },
        ],
      },
      issues: ['duplicate_pages_target'],
    },
    {
      input: {
        targets: [
          {
            accountId: ACCOUNT_ID,
            projectName: PROD_PROJECT,
            pagesEnvironment: 'production',
            environment: 'production',
            service: 'neuton-front',
          },
          {
            accountId: ACCOUNT_ID,
            projectName: PREVIEW_PROJECT,
            pagesEnvironment: 'production',
            environment: 'production',
            service: 'neuton-front',
          },
        ],
      },
      issues: ['duplicate_service_target'],
    },
  ];
  for (const testCase of semanticInvalid) {
    let caught: unknown;
    try {
      parsePagesReleaseConfig(testCase.input);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof PagesReleaseConfigError);
    assert.deepEqual(caught.issues, testCase.issues);
  }
});

test('rejects unsafe Pages API base URLs and invalid poll limits at creation', () => {
  assert.equal(PAGES_REQUEST_TIMEOUT_MS, 5_000);
  assert.equal(PAGES_POLL_INTERVAL_MS, 5_000);
  assert.equal(PAGES_POLL_DEADLINE_MS, 120_000);
  const { fetchImpl } = recordingFetch(() =>
    jsonResponse(deploymentEnvelope()),
  );
  const base = verifierOptions(fetchImpl);
  for (const apiBaseUrl of [
    'http://api.cloudflare.com/client/v4/',
    'https://user:password@api.cloudflare.com/client/v4/',
    'https://api.cloudflare.com/client/v4/?token=secret',
    'not-a-url',
  ]) {
    assert.throws(
      () => createPagesReleaseVerifier(PROD_CONFIG, { ...base, apiBaseUrl }),
      PagesReleaseConfigError,
    );
  }
  assert.doesNotThrow(() =>
    createPagesReleaseVerifier(PROD_CONFIG, {
      ...base,
      apiBaseUrl: 'http://127.0.0.1:4318/client/v4',
    }),
  );
  for (const overrides of [
    { requestTimeoutMs: 0 },
    { requestTimeoutMs: -1 },
    { requestTimeoutMs: 1.5 },
    { pollIntervalMs: 0 },
    { deadlineMs: 0 },
    { deadlineMs: Number.NaN },
  ]) {
    assert.throws(
      () => createPagesReleaseVerifier(PROD_CONFIG, { ...base, ...overrides }),
      PagesReleaseConfigError,
    );
  }
});

test('verifies a live production Pages deploy via loopback API and matches telemetry contract', async () => {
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
    if (request.url?.includes('/deployments/')) {
      response.end(JSON.stringify(deploymentEnvelope()));
      return;
    }
    response.end(JSON.stringify(projectEnvelope()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const verifier = createPagesReleaseVerifier(PROD_CONFIG, {
      apiToken: TOKEN,
      apiBaseUrl: `http://127.0.0.1:${address.port}/client/v4`,
      requestTimeoutMs: 1_000,
      pollIntervalMs: 10,
      deadlineMs: 2_000,
    });
    const result = await verifier.verifyDeployment(prodRequest());
    const releases = expectVerified(result);
    assert.deepEqual(releases, [
      {
        event: 'deployment_succeeded',
        platform: 'cloudflare_pages',
        environment: 'production',
        service: 'neuton-front',
        version: FRONT_SHA,
        deploymentId: DEPLOY_ID,
        action: 'deploy',
        timestamp: '2026-12-29T14:32:00.000Z',
      },
    ]);
    assert.deepEqual(hits, [
      {
        method: 'GET',
        url: `/client/v4/accounts/${ACCOUNT_ID}/pages/projects/${PROD_PROJECT}/deployments/${DEPLOY_ID}`,
        authorization: `Bearer ${TOKEN}`,
      },
      {
        method: 'GET',
        url: `/client/v4/accounts/${ACCOUNT_ID}/pages/projects/${PROD_PROJECT}`,
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(TOKEN));
    assert.ok(!serialized.includes('must-not-leak'));
    const [release] = releases;
    assert.ok(release);
    assert.equal(
      releaseDedupeKey(release),
      `cloudflare_pages/production/neuton-front/${DEPLOY_ID}`,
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
  } finally {
    await closeServer(server);
  }
});

test('keeps preview and production distinct and discards unrelated preview callbacks', async () => {
  const { fetchImpl: dualFetch, requests: dualRequests } = recordingFetch(
    (url) => {
      if (url.pathname.includes(PREVIEW_PROJECT)) {
        return jsonResponse(
          deploymentEnvelope({
            id: REDEPLOY_ID,
            project_name: PREVIEW_PROJECT,
            environment: 'preview',
            deployment_trigger: {
              type: 'github:pull_request',
              metadata: {
                branch: 'feat/preview-check',
                commit_hash: FRONT_SHA,
              },
            },
            latest_stage: {
              name: 'deploy',
              status: 'success',
              started_on: '2026-12-29T14:30:00Z',
              ended_on: '2026-12-29T14:31:00Z',
            },
          }),
        );
      }
      if (url.pathname.includes('/deployments/')) {
        return jsonResponse(deploymentEnvelope());
      }
      return jsonResponse(projectEnvelope());
    },
  );
  const dualVerifier = createPagesReleaseVerifier(
    DUAL_CONFIG,
    verifierOptions(dualFetch),
  );
  const previewReleases = expectVerified(
    await dualVerifier.verifyDeployment({
      accountId: ACCOUNT_ID,
      projectName: PREVIEW_PROJECT,
      deploymentId: REDEPLOY_ID,
      expectedVersion: FRONT_SHA,
      embeddedVersion: FRONT_SHA,
      pagesEnvironment: 'preview',
      expectedEnvironment: 'preview',
    }),
  );
  const [previewRelease] = previewReleases;
  assert.ok(previewRelease);
  assert.equal(previewRelease.environment, 'preview');
  assert.equal(previewRelease.service, 'neuton-front');
  assert.equal(previewRelease.deploymentId, REDEPLOY_ID);
  assert.equal(previewRelease.timestamp, '2026-12-29T14:31:00.000Z');
  assert.equal(dualRequests.length, 1);

  const prodReleases = expectVerified(
    await dualVerifier.verifyDeployment(
      prodRequest({
        pagesEnvironment: 'production',
        expectedEnvironment: 'production',
      }),
    ),
  );
  const [prodRelease] = prodReleases;
  assert.ok(prodRelease);
  assert.notEqual(
    releaseDedupeKey(previewRelease),
    releaseDedupeKey(prodRelease),
  );

  const { fetchImpl: prodOnlyFetch, requests: prodOnlyRequests } =
    recordingFetch(() =>
      jsonResponse(
        deploymentEnvelope({
          id: 'preview-dep-9',
          project_name: PROD_PROJECT,
          environment: 'preview',
          deployment_trigger: {
            type: 'github:pull_request',
            metadata: { branch: 'feat/unrelated', commit_hash: FRONT_SHA },
          },
        }),
      ),
    );
  const prodOnlyVerifier = createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(prodOnlyFetch),
  );
  expectRejected(
    await prodOnlyVerifier.verifyDeployment(
      prodRequest({
        deploymentId: 'preview-dep-9',
        pagesEnvironment: 'preview',
      }),
    ),
    'mismatched_target',
  );
  expectRejected(
    await prodOnlyVerifier.verifyDeployment(
      prodRequest({
        projectName: 'unrelated-preview-project',
        deploymentId: 'preview-dep-9',
      }),
    ),
    'mismatched_target',
  );
  assert.equal(prodOnlyRequests.length, 0);

  expectRejected(
    await prodOnlyVerifier.verifyDeployment(
      prodRequest({ deploymentId: 'preview-dep-9' }),
    ),
    'mismatched_target',
  );
  assert.equal(prodOnlyRequests.length, 1);
});

test('verifies same-SHA redeploys with distinct deployment IDs and completion times', async () => {
  let activeDeployId = DEPLOY_ID;
  let deployEndedAt = '2026-12-29T14:32:00Z';
  const { fetchImpl } = recordingFetch((url) => {
    if (url.pathname.includes('/deployments/')) {
      return jsonResponse(
        deploymentEnvelope({
          id: activeDeployId,
          deployment_trigger: {
            type: 'ad_hoc',
            metadata: { branch: 'main', commit_hash: FRONT_SHA },
          },
          latest_stage: {
            name: 'deploy',
            status: 'success',
            started_on: '2026-12-29T14:31:40Z',
            ended_on: deployEndedAt,
          },
        }),
      );
    }
    return jsonResponse(
      projectEnvelope({
        canonical_deployment: {
          id: activeDeployId,
          environment: 'production',
          deployment_trigger: { metadata: { commit_hash: FRONT_SHA } },
        },
      }),
    );
  });
  const verifier = createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(fetchImpl),
  );
  const first = expectVerified(
    await verifier.verifyDeployment(prodRequest({ deploymentId: DEPLOY_ID })),
  )[0];
  activeDeployId = REDEPLOY_ID;
  deployEndedAt = '2026-12-29T15:10:00Z';
  const second = expectVerified(
    await verifier.verifyDeployment(prodRequest({ deploymentId: REDEPLOY_ID })),
  )[0];
  assert.ok(first && second);
  assert.equal(first.version, FRONT_SHA);
  assert.equal(second.version, FRONT_SHA);
  assert.equal(first.action, 'deploy');
  assert.equal(second.action, 'deploy');
  assert.equal(first.timestamp, '2026-12-29T14:32:00.000Z');
  assert.equal(second.timestamp, '2026-12-29T15:10:00.000Z');
  assert.notEqual(releaseDedupeKey(first), releaseDedupeKey(second));
});

test('verifies production rollbacks with activation evidence and rejects invalid rollback attempts', async () => {
  const rollbackOpId = 'rb-pages-20261229-1';
  const rollbackActivatedAt = '2026-12-29T16:35:00+02:00';
  let canonicalId = DEPLOY_ID;
  const { fetchImpl, requests } = recordingFetch((url) => {
    if (url.pathname.includes('/deployments/')) {
      return jsonResponse(deploymentEnvelope());
    }
    return jsonResponse(
      projectEnvelope({
        canonical_deployment: {
          id: canonicalId,
          environment: 'production',
          deployment_trigger: { metadata: { commit_hash: FRONT_SHA } },
        },
      }),
    );
  });
  const verifier = createPagesReleaseVerifier(
    DUAL_CONFIG,
    verifierOptions(fetchImpl),
  );

  const rollbackReleases = expectVerified(
    await verifier.verifyDeployment(
      prodRequest({
        expectedAction: 'rollback',
        rollbackActivation: {
          operationId: rollbackOpId,
          activatedAt: rollbackActivatedAt,
        },
      }),
    ),
  );
  const [rollback] = rollbackReleases;
  assert.ok(rollback);
  assert.equal(rollback.action, 'rollback');
  assert.equal(rollback.version, FRONT_SHA);
  assert.equal(rollback.deploymentId, rollbackOpId);
  assert.equal(rollback.timestamp, '2026-12-29T14:35:00.000Z');
  assert.equal(
    releaseDedupeKey(rollback),
    `cloudflare_pages/production/neuton-front/${rollbackOpId}`,
  );
  assert.equal(requests.length, 2);

  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({ expectedAction: 'rollback' }),
    ),
    'unverified_status',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        expectedAction: 'deploy',
        rollbackActivation: {
          operationId: rollbackOpId,
          activatedAt: rollbackActivatedAt,
        },
      }),
    ),
    'mismatched_action',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        expectedAction: 'rollback',
        rollbackActivation: {
          operationId: DEPLOY_ID,
          activatedAt: rollbackActivatedAt,
        },
      }),
    ),
    'mismatched_deployment',
  );
  expectRejected(
    await verifier.verifyDeployment({
      accountId: ACCOUNT_ID,
      projectName: PREVIEW_PROJECT,
      deploymentId: REDEPLOY_ID,
      expectedVersion: FRONT_SHA,
      pagesEnvironment: 'preview',
      expectedAction: 'rollback',
      rollbackActivation: {
        operationId: rollbackOpId,
        activatedAt: rollbackActivatedAt,
      },
    }),
    'mismatched_target',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        expectedAction: 'rollback',
        rollbackActivation: {
          operationId: rollbackOpId,
          activatedAt: '2026-12-29T14:31:59Z',
        },
      }),
    ),
    'invalid_completion_time',
  );
  canonicalId = 'other-canonical-id';
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        expectedAction: 'rollback',
        rollbackActivation: {
          operationId: rollbackOpId,
          activatedAt: rollbackActivatedAt,
        },
      }),
    ),
    'mismatched_deployment',
  );
});

test('rejects invalid requests, embedded dev version, mismatched SHAs and bad tokens without calling Cloudflare', async () => {
  const { fetchImpl, requests } = recordingFetch(() => {
    throw new Error('fetch must not be called');
  });
  const verifier = createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(fetchImpl),
  );
  expectRejected(
    await verifier.verifyDeployment(prodRequest({ embeddedVersion: 'dev' })),
    'mismatched_revision',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({ embeddedVersion: OTHER_SHA }),
    ),
    'mismatched_revision',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({ embeddedVersion: FRONT_SHA.slice(0, 12) }),
    ),
    'mismatched_revision',
  );
  expectRejected(
    await verifier.verifyDeployment(prodRequest({ expectedVersion: 'dev' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({ expectedVersion: FRONT_SHA.slice(0, 7) }),
    ),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(prodRequest({ accountId: '../bad' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(prodRequest({ projectName: 'Bad_Name' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(prodRequest({ deploymentId: '../dep' })),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({ expectedService: 'neuton-api' }),
    ),
    'mismatched_target',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        rollbackActivation: {
          operationId: 'bad/id',
          activatedAt: '2026-12-29T14:35:00Z',
        },
      }),
    ),
    'invalid_request',
  );
  expectRejected(
    await verifier.verifyDeployment(
      prodRequest({
        rollbackActivation: {
          operationId: 'rb-1',
          activatedAt: 'not-a-date',
        },
      }),
    ),
    'invalid_request',
  );
  assert.equal(requests.length, 0);

  for (const apiToken of ['', 'bad token', 'bad\ntoken', 'x'.repeat(513)]) {
    const unauthenticated = createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(fetchImpl, { apiToken }),
    );
    expectRejected(
      await unauthenticated.verifyDeployment(prodRequest()),
      'invalid_credentials',
    );
  }
  assert.equal(requests.length, 0);
});

test('rejects terminal failures, skipped deploys, mismatched fields and invalid envelopes', async () => {
  for (const status of ['failure', 'canceled']) {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(
        deploymentEnvelope({
          latest_stage: {
            name: 'build',
            status,
            started_on: '2026-12-29T14:25:00Z',
            ended_on: '2026-12-29T14:26:00Z',
          },
        }),
      ),
    );
    const verifier = createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(
      await verifier.verifyDeployment(prodRequest()),
      'deployment_failed',
    );
    assert.equal(requests.length, 1);
  }

  const deployCases: readonly {
    readonly body: unknown;
    readonly reason: ReleaseRejectionReason;
  }[] = [
    {
      body: deploymentEnvelope({ is_skipped: true }),
      reason: 'unverified_status',
    },
    {
      body: deploymentEnvelope({
        latest_stage: { name: 'deploy', status: 'skipped' },
      }),
      reason: 'unverified_status',
    },
    {
      body: deploymentEnvelope({
        latest_stage: { name: 'unknown_stage', status: 'success' },
      }),
      reason: 'unverified_status',
    },
    {
      body: deploymentEnvelope({
        latest_stage: { name: 'deploy', status: 'paused' },
      }),
      reason: 'unverified_status',
    },
    {
      body: deploymentEnvelope({
        deployment_trigger: {
          type: 'restart',
          metadata: { commit_hash: FRONT_SHA },
        },
      }),
      reason: 'unverified_trigger',
    },
    {
      body: deploymentEnvelope({ id: 'dep-other' }),
      reason: 'mismatched_deployment',
    },
    {
      body: deploymentEnvelope({ project_name: 'other-project' }),
      reason: 'mismatched_target',
    },
    {
      body: deploymentEnvelope({
        deployment_trigger: {
          type: 'github:push',
          metadata: { commit_hash: OTHER_SHA },
        },
      }),
      reason: 'mismatched_revision',
    },
    {
      body: deploymentEnvelope({
        deployment_trigger: {
          type: 'github:push',
          metadata: { commit_hash: FRONT_SHA.slice(0, 12) },
        },
      }),
      reason: 'mismatched_revision',
    },
    {
      body: deploymentEnvelope({
        latest_stage: {
          name: 'deploy',
          status: 'success',
          started_on: '2026-12-29T14:31:40Z',
          ended_on: null,
        },
      }),
      reason: 'invalid_completion_time',
    },
    {
      body: deploymentEnvelope({
        latest_stage: {
          name: 'deploy',
          status: 'success',
          started_on: '2026-12-29T14:32:01Z',
          ended_on: '2026-12-29T14:32:00Z',
        },
      }),
      reason: 'invalid_completion_time',
    },
    {
      body: deploymentEnvelope({
        created_on: '2026-12-29T14:33:00Z',
      }),
      reason: 'invalid_completion_time',
    },
    {
      body: deploymentEnvelope({ created_on: 'invalid-date' }),
      reason: 'invalid_record',
    },
    {
      body: deploymentEnvelope({ latest_stage: null }),
      reason: 'invalid_record',
    },
    {
      body: deploymentEnvelope({}, { success: false }),
      reason: 'invalid_record',
    },
  ];
  for (const testCase of deployCases) {
    const { fetchImpl, requests } = recordingFetch(() =>
      jsonResponse(testCase.body),
    );
    const verifier = createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(
      await verifier.verifyDeployment(prodRequest()),
      testCase.reason,
    );
    assert.equal(requests.length, 1);
  }

  const projectCases: readonly {
    readonly body: unknown;
    readonly reason: ReleaseRejectionReason;
  }[] = [
    {
      body: projectEnvelope({ name: 'other-project' }),
      reason: 'mismatched_target',
    },
    {
      body: projectEnvelope({ canonical_deployment: null }),
      reason: 'unverified_status',
    },
    {
      body: projectEnvelope({
        canonical_deployment: {
          id: 'dep-different',
          environment: 'production',
        },
      }),
      reason: 'mismatched_deployment',
    },
    {
      body: projectEnvelope({
        canonical_deployment: {
          id: DEPLOY_ID,
          environment: 'preview',
        },
      }),
      reason: 'mismatched_target',
    },
    {
      body: projectEnvelope({
        canonical_deployment: {
          id: DEPLOY_ID,
          environment: 'production',
          deployment_trigger: { metadata: { commit_hash: OTHER_SHA } },
        },
      }),
      reason: 'mismatched_revision',
    },
    {
      body: projectEnvelope({}, { success: false }),
      reason: 'invalid_record',
    },
  ];
  for (const testCase of projectCases) {
    const { fetchImpl } = recordingFetch((url) =>
      jsonResponse(
        url.pathname.includes('/deployments/')
          ? deploymentEnvelope()
          : testCase.body,
      ),
    );
    const verifier = createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(
      await verifier.verifyDeployment(prodRequest()),
      testCase.reason,
    );
  }

  const nonJson = recordingFetch(
    () => new Response('<html>synthetic</html>', { status: 200 }),
  );
  expectRejected(
    await createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(nonJson.fetchImpl),
    ).verifyDeployment(prodRequest()),
    'invalid_record',
  );
  const oversized = recordingFetch(
    () => new Response('x'.repeat(131_073), { status: 200 }),
  );
  expectRejected(
    await createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(oversized.fetchImpl),
    ).verifyDeployment(prodRequest()),
    'invalid_record',
  );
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
    const verifier = createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(fetchImpl),
    );
    expectRejected(await verifier.verifyDeployment(prodRequest()), reason);
    assert.equal(requests.length, 1);
  }
});

test('polls non-terminal Pages stages until deploy succeeds and keeps stage completion time', async () => {
  const clock = createFakeClock();
  const stages = [
    { name: 'queued', status: 'idle', ended_on: null },
    { name: 'build', status: 'success', ended_on: '2026-12-29T14:31:30Z' },
    { name: 'deploy', status: 'active', ended_on: null },
    {
      name: 'deploy',
      status: 'success',
      started_on: '2026-12-29T14:31:40Z',
      ended_on: '2026-12-29T14:32:00Z',
    },
  ];
  let deployPolls = 0;
  const { fetchImpl } = recordingFetch((url) => {
    if (url.pathname.includes('/deployments/')) {
      const stage = stages[deployPolls] ?? stages[stages.length - 1];
      deployPolls += 1;
      return jsonResponse(deploymentEnvelope({ latest_stage: stage }));
    }
    return jsonResponse(projectEnvelope());
  });
  const verifier = createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(fetchImpl, {
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 100,
      deadlineMs: 1_000,
    }),
  );
  const releases = expectVerified(
    await verifier.verifyDeployment(prodRequest()),
  );
  assert.equal(releases[0]?.timestamp, '2026-12-29T14:32:00.000Z');
  assert.equal(deployPolls, 4);
  assert.deepEqual(clock.sleeps, [100, 100, 100]);
  assert.equal(clock.elapsed(), 300);
});

test('returns pending incomplete, timeout and unavailable when deadline expires', async () => {
  const incompleteClock = createFakeClock();
  const { fetchImpl: incompleteFetch } = recordingFetch(() =>
    jsonResponse(
      deploymentEnvelope({
        latest_stage: { name: 'build', status: 'active', ended_on: null },
      }),
    ),
  );
  expectPending(
    await createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(incompleteFetch, {
        now: incompleteClock.now,
        sleep: incompleteClock.sleep,
        pollIntervalMs: 100,
        deadlineMs: 250,
      }),
    ).verifyDeployment(prodRequest()),
    'incomplete',
  );
  assert.deepEqual(incompleteClock.sleeps, [100, 100, 50]);

  const signals: (AbortSignal | null | undefined)[] = [];
  const hangingFetch: PagesFetch = (_url, init) => {
    signals.push(init.signal);
    return new Promise<Response>(() => undefined);
  };
  const timeoutResult = await createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(hangingFetch, {
      requestTimeoutMs: 15,
      pollIntervalMs: 5,
      deadlineMs: 50,
    }),
  ).verifyDeployment(prodRequest());
  expectPending(timeoutResult, 'timeout');
  assert.ok(signals.length >= 1);
  assert.ok(signals.every((signal) => signal?.aborted === true));

  const unavailableClock = createFakeClock();
  const { fetchImpl: unavailableFetch } = recordingFetch(
    () => new Response('busy', { status: 503 }),
  );
  expectPending(
    await createPagesReleaseVerifier(
      PROD_CONFIG,
      verifierOptions(unavailableFetch, {
        now: unavailableClock.now,
        sleep: unavailableClock.sleep,
        pollIntervalMs: 40,
        deadlineMs: 100,
      }),
    ).verifyDeployment(prodRequest()),
    'unavailable',
  );
  assert.deepEqual(unavailableClock.sleeps, [40, 40, 20]);
});

test('retries transient network and HTTP failures and rejects redirects without leaking token', async () => {
  const clock = createFakeClock();
  let attempt = 0;
  const fetchImpl: PagesFetch = (url) => {
    attempt += 1;
    if (attempt === 1) {
      return Promise.reject(new Error('synthetic network failure'));
    }
    if (attempt === 2) {
      return Promise.resolve(new Response('rate limited', { status: 429 }));
    }
    if (url.pathname.includes('/deployments/')) {
      return Promise.resolve(jsonResponse(deploymentEnvelope()));
    }
    return Promise.resolve(jsonResponse(projectEnvelope()));
  };
  const verifier = createPagesReleaseVerifier(
    PROD_CONFIG,
    verifierOptions(fetchImpl, {
      now: clock.now,
      sleep: clock.sleep,
      pollIntervalMs: 25,
      deadlineMs: 1_000,
    }),
  );
  const releases = expectVerified(
    await verifier.verifyDeployment(prodRequest()),
  );
  assert.equal(releases[0]?.version, FRONT_SHA);
  assert.equal(attempt, 4);
  assert.deepEqual(clock.sleeps, [25, 25]);

  const redirectClock = createFakeClock();
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? '/');
    if (request.url === '/redirected') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(deploymentEnvelope()));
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
    const redirectVerifier = createPagesReleaseVerifier(PROD_CONFIG, {
      apiToken: TOKEN,
      apiBaseUrl: `http://127.0.0.1:${address.port}/client/v4/`,
      requestTimeoutMs: 5_000,
      pollIntervalMs: 5_000,
      deadlineMs: 5_000,
      now: redirectClock.now,
      sleep: redirectClock.sleep,
    });
    expectPending(
      await redirectVerifier.verifyDeployment(prodRequest()),
      'unavailable',
    );
    assert.ok(hits.length >= 1);
    assert.ok(!hits.includes('/redirected'));
  } finally {
    await closeServer(server);
  }
});
