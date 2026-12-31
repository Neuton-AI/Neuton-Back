import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type ReleaseAction,
  type ReleasePlatform,
  type ReleaseVerificationResult,
  type VerifiedRelease,
  normalizeFullRevision,
} from './contract.js';
import {
  type ReleaseDedupeStore,
  openReleaseDedupeStore,
} from './dedupe.js';
import {
  PAGES_API_BASE_URL,
  PAGES_REQUEST_TIMEOUT_MS,
  type PagesDeploymentRequest,
  type PagesReleaseConfig,
  type PagesVerifierOptions,
  createPagesReleaseVerifier,
  parsePagesReleaseConfig,
} from './pages.js';
import {
  type OtlpReleasePublisherOptions,
  type ReleasePublishSummary,
  type ReleasePublisher,
  createOtlpReleasePublisher,
} from './publish.js';
import {
  RENDER_API_BASE_URL,
  RENDER_REQUEST_TIMEOUT_MS,
  type RenderDeploymentRequest,
  type RenderReleaseConfig,
  type RenderVerifierOptions,
  createRenderReleaseVerifier,
  parseRenderReleaseConfig,
} from './render.js';

const DEFAULT_RECONCILE_LOOKBACK = 5;
const MAX_RECONCILE_LOOKBACK = 20;
const MAX_LIST_RESPONSE_BYTES = 262_144;

const renderListEntrySchema = z.object({
  deploy: z
    .object({
      id: z.string(),
      status: z.string(),
      trigger: z.string().nullish(),
      commit: z.object({ id: z.string().nullish() }).nullish(),
    })
    .optional(),
  id: z.string().optional(),
  status: z.string().optional(),
  trigger: z.string().nullish(),
  commit: z.object({ id: z.string().nullish() }).nullish(),
});

const pagesListEnvelopeSchema = z.object({
  success: z.boolean(),
  result: z
    .array(
      z.object({
        id: z.string(),
        environment: z.string().nullish(),
        deployment_trigger: z
          .object({
            metadata: z
              .object({
                commit_hash: z.string().nullish(),
              })
              .nullish(),
          })
          .nullish(),
        latest_stage: z
          .object({
            name: z.string().nullish(),
            status: z.string().nullish(),
          })
          .nullish(),
      }),
    )
    .nullish(),
});

export type ReleaseRunTarget =
  | {
      readonly platform: 'render';
      readonly request: RenderDeploymentRequest;
    }
  | {
      readonly platform: 'cloudflare_pages';
      readonly request: PagesDeploymentRequest;
    };

export interface ReleaseRunnerDependencies {
  readonly render?: {
    readonly config: RenderReleaseConfig;
    readonly options: RenderVerifierOptions;
  };
  readonly pages?: {
    readonly config: PagesReleaseConfig;
    readonly options: PagesVerifierOptions;
  };
  readonly publisher: ReleasePublisher;
  readonly dedupe?: ReleaseDedupeStore;
}

export interface ReleaseRunOutcome {
  readonly platform: ReleasePlatform;
  readonly verification: ReleaseVerificationResult;
  readonly publish?: ReleasePublishSummary;
}

export interface ReconcileSummary {
  readonly inspected: number;
  readonly verified: number;
  readonly published: number;
  readonly duplicates: number;
  readonly failed: number;
  readonly pending: number;
  readonly rejected: number;
  readonly discoveryErrors: number;
}

type HostJsonFetch = (url: URL, init: RequestInit) => Promise<Response>;

async function fetchBoundedJson(
  url: URL,
  token: string,
  timeoutMs: number,
  fetchImpl: HostJsonFetch,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_LIST_RESPONSE_BYTES) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function executeReleaseMarkerRun(
  target: ReleaseRunTarget,
  deps: ReleaseRunnerDependencies,
): Promise<ReleaseRunOutcome> {
  let verification: ReleaseVerificationResult;
  if (target.platform === 'render') {
    if (!deps.render) {
      verification = { outcome: 'rejected', reason: 'mismatched_target' };
    } else {
      const verifier = createRenderReleaseVerifier(
        deps.render.config,
        deps.render.options,
      );
      verification = await verifier.verifyDeployment(target.request);
    }
  } else {
    if (!deps.pages) {
      verification = { outcome: 'rejected', reason: 'mismatched_target' };
    } else {
      const verifier = createPagesReleaseVerifier(
        deps.pages.config,
        deps.pages.options,
      );
      verification = await verifier.verifyDeployment(target.request);
    }
  }

  if (verification.outcome !== 'verified') {
    return { platform: target.platform, verification };
  }

  const publish = await deps.publisher.publishAll(
    verification.releases,
    deps.dedupe,
  );
  if (deps.dedupe) {
    await deps.dedupe.save().catch(() => undefined);
  }
  return { platform: target.platform, verification, publish };
}

function normalizeLookback(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_RECONCILE_LOOKBACK;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECONCILE_LOOKBACK) {
    return DEFAULT_RECONCILE_LOOKBACK;
  }
  return limit;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): URL {
  const base = raw?.trim() || fallback;
  const withSlash = base.endsWith('/') ? base : `${base}/`;
  return new URL(withSlash);
}

interface PlatformReconcileCounts {
  inspected: number;
  verified: number;
  pending: number;
  rejected: number;
  discoveryErrors: number;
  readonly releases: VerifiedRelease[];
}

function emptyPlatformCounts(): PlatformReconcileCounts {
  return {
    inspected: 0,
    verified: 0,
    pending: 0,
    rejected: 0,
    discoveryErrors: 0,
    releases: [],
  };
}

function recordVerificationOutcome(
  counts: PlatformReconcileCounts,
  result: ReleaseVerificationResult,
): void {
  if (result.outcome === 'verified') {
    counts.verified += result.releases.length;
    counts.releases.push(...result.releases);
  } else if (result.outcome === 'pending') {
    counts.pending += 1;
  } else {
    counts.rejected += 1;
  }
}

async function reconcileRenderTargets(
  render: NonNullable<ReleaseRunnerDependencies['render']>,
  limit: number,
): Promise<PlatformReconcileCounts> {
  const counts = emptyPlatformCounts();
  const config = parseRenderReleaseConfig(render.config);
  const verifier = createRenderReleaseVerifier(config, render.options);
  const fetchImpl = render.options.fetchImpl ?? fetch;
  const baseUrl = normalizeBaseUrl(
    render.options.apiBaseUrl,
    RENDER_API_BASE_URL,
  );
  const timeoutMs =
    render.options.requestTimeoutMs ?? RENDER_REQUEST_TIMEOUT_MS;

  for (const target of config.targets) {
    const listUrl = new URL(
      `services/${encodeURIComponent(target.serviceId)}/deploys?limit=${limit}`,
      baseUrl,
    );
    const raw = await fetchBoundedJson(
      listUrl,
      render.options.apiKey,
      timeoutMs,
      fetchImpl,
    );
    const parsed = z.array(renderListEntrySchema).safeParse(raw);
    if (!parsed.success) {
      counts.discoveryErrors += 1;
      continue;
    }
    for (const item of parsed.data.slice(0, limit)) {
      const record = item.deploy ?? item;
      const sha = normalizeFullRevision(record.commit?.id);
      if (!record.id || record.status !== 'live' || !sha) continue;
      counts.inspected += 1;
      const expectedAction: ReleaseAction =
        record.trigger === 'rollback' ? 'rollback' : 'deploy';
      const result = await verifier.verifyDeployment({
        serviceId: target.serviceId,
        deployId: record.id,
        expectedVersion: sha,
        expectedEnvironment: target.environment,
        expectedAction,
      });
      recordVerificationOutcome(counts, result);
    }
  }
  return counts;
}

async function reconcilePagesTargets(
  pages: NonNullable<ReleaseRunnerDependencies['pages']>,
  limit: number,
): Promise<PlatformReconcileCounts> {
  const counts = emptyPlatformCounts();
  const config = parsePagesReleaseConfig(pages.config);
  const verifier = createPagesReleaseVerifier(config, pages.options);
  const fetchImpl = pages.options.fetchImpl ?? fetch;
  const baseUrl = normalizeBaseUrl(
    pages.options.apiBaseUrl,
    PAGES_API_BASE_URL,
  );
  const timeoutMs = pages.options.requestTimeoutMs ?? PAGES_REQUEST_TIMEOUT_MS;

  for (const target of config.targets) {
    const listUrl = new URL(
      `accounts/${encodeURIComponent(target.accountId)}/pages/projects/${encodeURIComponent(target.projectName)}/deployments?per_page=${limit}`,
      baseUrl,
    );
    const raw = await fetchBoundedJson(
      listUrl,
      pages.options.apiToken,
      timeoutMs,
      fetchImpl,
    );
    const parsed = pagesListEnvelopeSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.success || !parsed.data.result) {
      counts.discoveryErrors += 1;
      continue;
    }
    for (const deployment of parsed.data.result.slice(0, limit)) {
      const sha = normalizeFullRevision(
        deployment.deployment_trigger?.metadata?.commit_hash,
      );
      if (
        deployment.environment !== target.pagesEnvironment ||
        deployment.latest_stage?.name !== 'deploy' ||
        deployment.latest_stage.status !== 'success' ||
        !sha
      ) {
        continue;
      }
      counts.inspected += 1;
      const result = await verifier.verifyDeployment({
        accountId: target.accountId,
        projectName: target.projectName,
        deploymentId: deployment.id,
        expectedVersion: sha,
        pagesEnvironment: target.pagesEnvironment,
        expectedEnvironment: target.environment,
        expectedAction: 'deploy',
      });
      recordVerificationOutcome(counts, result);
    }
  }
  return counts;
}

export async function reconcileHostReleases(
  deps: ReleaseRunnerDependencies,
  options: { readonly lookbackLimit?: number } = {},
): Promise<ReconcileSummary> {
  const limit = normalizeLookback(options.lookbackLimit);
  const renderCounts = deps.render
    ? await reconcileRenderTargets(deps.render, limit)
    : emptyPlatformCounts();
  const pagesCounts = deps.pages
    ? await reconcilePagesTargets(deps.pages, limit)
    : emptyPlatformCounts();
  const verifiedReleases = [...renderCounts.releases, ...pagesCounts.releases];

  let published = 0;
  let duplicates = 0;
  let failed = 0;
  if (verifiedReleases.length > 0) {
    const summary = await deps.publisher.publishAll(
      verifiedReleases,
      deps.dedupe,
    );
    published = summary.published;
    duplicates = summary.duplicates;
    failed = summary.failed;
    if (deps.dedupe) {
      await deps.dedupe.save().catch(() => undefined);
    }
  }

  return {
    inspected: renderCounts.inspected + pagesCounts.inspected,
    verified: renderCounts.verified + pagesCounts.verified,
    published,
    duplicates,
    failed,
    pending: renderCounts.pending + pagesCounts.pending,
    rejected: renderCounts.rejected + pagesCounts.rejected,
    discoveryErrors: renderCounts.discoveryErrors + pagesCounts.discoveryErrors,
  };
}

function parseJsonEnv<T>(
  raw: string | undefined,
  parser: (input: unknown) => T,
): T | undefined {
  if (!raw?.trim()) return undefined;
  const parsed: unknown = JSON.parse(raw);
  return parser(parsed);
}

export async function runReleaseCli(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly mode: string; readonly outcome: unknown }> {
  const otlpEndpoint = env.GRAFANA_OTLP_LOGS_ENDPOINT?.trim() ?? '';
  const otlpAuth = env.GRAFANA_OTLP_AUTH_HEADER?.trim() ?? '';
  if (!otlpEndpoint || !otlpAuth) {
    return {
      mode: 'skipped',
      outcome: { reason: 'otlp_not_configured' },
    };
  }

  const publisherOptions: OtlpReleasePublisherOptions = {
    endpoint: otlpEndpoint,
    authorizationHeader: otlpAuth,
  };
  const publisher = createOtlpReleasePublisher(publisherOptions);
  const dedupe = await openReleaseDedupeStore({
    filePath: env.RELEASE_DEDUPE_STATE_PATH?.trim() || undefined,
  });

  const renderConfig = parseJsonEnv(
    env.RENDER_RELEASE_TARGETS_JSON,
    parseRenderReleaseConfig,
  );
  const pagesConfig = parseJsonEnv(
    env.PAGES_RELEASE_TARGETS_JSON,
    parsePagesReleaseConfig,
  );

  const deps: ReleaseRunnerDependencies = {
    ...(renderConfig &&
      env.RENDER_API_KEY && {
        render: {
          config: renderConfig,
          options: { apiKey: env.RENDER_API_KEY },
        },
      }),
    ...(pagesConfig &&
      env.CLOUDFLARE_PAGES_API_TOKEN && {
        pages: {
          config: pagesConfig,
          options: { apiToken: env.CLOUDFLARE_PAGES_API_TOKEN },
        },
      }),
    publisher,
    dedupe,
  };

  const mode = (env.RELEASE_RUNNER_MODE ?? 'reconcile').trim();
  if (mode === 'render' && env.RELEASE_SERVICE_ID && env.RELEASE_DEPLOYMENT_ID) {
    const outcome = await executeReleaseMarkerRun(
      {
        platform: 'render',
        request: {
          serviceId: env.RELEASE_SERVICE_ID,
          deployId: env.RELEASE_DEPLOYMENT_ID,
          expectedVersion: env.RELEASE_EXPECTED_VERSION ?? '',
          ...(env.RELEASE_ACTION === 'rollback' || env.RELEASE_ACTION === 'deploy'
            ? { expectedAction: env.RELEASE_ACTION }
            : {}),
        },
      },
      deps,
    );
    return { mode, outcome };
  }

  if (
    mode === 'cloudflare_pages' &&
    env.RELEASE_ACCOUNT_ID &&
    env.RELEASE_PROJECT_NAME &&
    env.RELEASE_DEPLOYMENT_ID
  ) {
    const outcome = await executeReleaseMarkerRun(
      {
        platform: 'cloudflare_pages',
        request: {
          accountId: env.RELEASE_ACCOUNT_ID,
          projectName: env.RELEASE_PROJECT_NAME,
          deploymentId: env.RELEASE_DEPLOYMENT_ID,
          expectedVersion: env.RELEASE_EXPECTED_VERSION ?? '',
          ...(env.RELEASE_ACTION === 'rollback' || env.RELEASE_ACTION === 'deploy'
            ? { expectedAction: env.RELEASE_ACTION }
            : {}),
          ...(env.RELEASE_ROLLBACK_OPERATION_ID && env.RELEASE_ROLLBACK_ACTIVATED_AT
            ? {
                rollbackActivation: {
                  operationId: env.RELEASE_ROLLBACK_OPERATION_ID,
                  activatedAt: env.RELEASE_ROLLBACK_ACTIVATED_AT,
                },
              }
            : {}),
        },
      },
      deps,
    );
    return { mode, outcome };
  }

  const outcome = await reconcileHostReleases(deps);
  return { mode: 'reconcile', outcome };
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  runReleaseCli()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((error: unknown) => {
      const name = error instanceof Error ? error.name : 'Error';
      process.stdout.write(
        `${JSON.stringify({ mode: 'error', outcome: { error: name } })}\n`,
      );
    });
}
