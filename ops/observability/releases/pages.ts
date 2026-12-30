import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  RELEASE_ACTIONS,
  RELEASE_ENVIRONMENTS,
  RELEASE_SERVICES,
  createVerifiedRelease,
  normalizeFullRevision,
  normalizeReleaseTimestamp,
  pendingReleaseResult,
  rejectedReleaseResult,
  verifiedReleaseResult,
} from './contract.js';
import type {
  ReleaseAction,
  ReleaseEnvironment,
  ReleasePendingReason,
  ReleaseRejectionReason,
  ReleaseService,
  ReleaseVerificationResult,
} from './contract.js';

export const PAGES_API_BASE_URL = 'https://api.cloudflare.com/client/v4/';
export const PAGES_REQUEST_TIMEOUT_MS = 5_000;
export const PAGES_POLL_INTERVAL_MS = 5_000;
export const PAGES_POLL_DEADLINE_MS = 120_000;
const MAX_PAGES_RESPONSE_BYTES = 131_072;

export const PAGES_DEPLOYMENT_ENVIRONMENTS = ['production', 'preview'] as const;
export type PagesDeploymentEnvironment =
  (typeof PAGES_DEPLOYMENT_ENVIRONMENTS)[number];

const PAGES_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PAGES_PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PAGES_DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const PAGES_ALLOWED_TRIGGERS = [
  'github:push',
  'gitlab:push',
  'github:pull_request',
  'gitlab:merge_request',
  'ad_hoc',
  'deploy_hook',
] as const;

const PAGES_INCOMPLETE_STAGES = [
  'queued',
  'initialize',
  'clone_repo',
  'build',
] as const;
const PAGES_INCOMPLETE_STATUSES = ['idle', 'active'] as const;
const PAGES_FAILED_STATUSES = ['failure', 'canceled'] as const;

const pagesTargetSchema = z.strictObject({
  accountId: z.string().regex(PAGES_ACCOUNT_ID_PATTERN),
  projectName: z.string().regex(PAGES_PROJECT_NAME_PATTERN),
  pagesEnvironment: z.enum(PAGES_DEPLOYMENT_ENVIRONMENTS),
  environment: z.enum(RELEASE_ENVIRONMENTS),
  service: z.enum(RELEASE_SERVICES),
});

const pagesConfigSchema = z.strictObject({
  targets: z.array(pagesTargetSchema).min(1),
});

const pagesStageSchema = z.object({
  name: z.string(),
  status: z.string(),
  started_on: z.string().nullish(),
  ended_on: z.string().nullish(),
});

const pagesDeploymentSchema = z.object({
  id: z.string(),
  project_name: z.string().nullish(),
  environment: z.string(),
  is_skipped: z.boolean().nullish(),
  created_on: z.string().nullish(),
  modified_on: z.string().nullish(),
  deployment_trigger: z
    .object({
      type: z.string(),
      metadata: z
        .object({
          commit_hash: z.string().nullish(),
          branch: z.string().nullish(),
        })
        .nullish(),
    })
    .nullish(),
  latest_stage: pagesStageSchema.nullish(),
});

const pagesDeploymentEnvelopeSchema = z.object({
  success: z.boolean(),
  result: pagesDeploymentSchema.nullish(),
});

const pagesCanonicalSchema = z.object({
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
});

const pagesProjectEnvelopeSchema = z.object({
  success: z.boolean(),
  result: z
    .object({
      name: z.string().nullish(),
      canonical_deployment: pagesCanonicalSchema.nullish(),
    })
    .nullish(),
});

type PagesDeploymentRecord = z.infer<typeof pagesDeploymentSchema>;
type PagesProjectRecord = NonNullable<
  z.infer<typeof pagesProjectEnvelopeSchema>['result']
>;

export interface PagesReleaseTarget {
  readonly accountId: string;
  readonly projectName: string;
  readonly pagesEnvironment: PagesDeploymentEnvironment;
  readonly environment: ReleaseEnvironment;
  readonly service: 'neuton-front';
}

export interface PagesReleaseConfig {
  readonly targets: readonly PagesReleaseTarget[];
}

export class PagesReleaseConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    const bounded = [...new Set(issues)];
    super(`invalid Pages release configuration: ${bounded.join(', ')}`);
    this.name = 'PagesReleaseConfigError';
    this.issues = bounded;
  }
}

export function parsePagesReleaseConfig(input: unknown): PagesReleaseConfig {
  const parsed = pagesConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new PagesReleaseConfigError(['invalid_config']);
  }
  const issues: string[] = [];
  const pagesTargets = new Set<string>();
  const serviceTargets = new Set<string>();
  const targets: PagesReleaseTarget[] = [];
  for (const target of parsed.data.targets) {
    if (target.service !== 'neuton-front') {
      issues.push('non_frontend_service_on_pages');
      continue;
    }
    if (
      target.pagesEnvironment === 'preview' &&
      target.environment === 'production'
    ) {
      issues.push('preview_mapped_to_production');
    }
    if (
      target.pagesEnvironment === 'production' &&
      target.environment === 'preview'
    ) {
      issues.push('production_mapped_to_preview');
    }
    const pagesKey = `${target.accountId}/${target.projectName}/${target.pagesEnvironment}`;
    if (pagesTargets.has(pagesKey)) issues.push('duplicate_pages_target');
    pagesTargets.add(pagesKey);
    const serviceKey = `${target.environment}/${target.service}`;
    if (serviceTargets.has(serviceKey)) issues.push('duplicate_service_target');
    serviceTargets.add(serviceKey);
    targets.push({
      accountId: target.accountId,
      projectName: target.projectName,
      pagesEnvironment: target.pagesEnvironment,
      environment: target.environment,
      service: target.service,
    });
  }
  if (issues.length > 0) throw new PagesReleaseConfigError(issues);
  return { targets };
}

export type PagesFetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface PagesVerifierOptions {
  readonly apiToken: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: PagesFetch;
  readonly requestTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface PagesRollbackActivation {
  readonly operationId: string;
  readonly activatedAt: string;
}

export interface PagesDeploymentRequest {
  readonly accountId: string;
  readonly projectName: string;
  readonly deploymentId: string;
  readonly expectedVersion: string;
  readonly embeddedVersion?: string;
  readonly pagesEnvironment?: PagesDeploymentEnvironment;
  readonly expectedEnvironment?: ReleaseEnvironment;
  readonly expectedService?: ReleaseService;
  readonly expectedAction?: ReleaseAction;
  readonly rollbackActivation?: PagesRollbackActivation;
}

export interface PagesReleaseVerifier {
  verifyDeployment(
    request: PagesDeploymentRequest,
  ): Promise<ReleaseVerificationResult>;
}

interface ResolvedPagesOptions {
  readonly apiToken: string;
  readonly apiBaseUrl: URL;
  readonly fetchImpl: PagesFetch;
  readonly requestTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

interface FetchResponse {
  readonly kind: 'response';
  readonly status: number;
  readonly text: string;
}

interface FetchTimeout {
  readonly kind: 'timeout';
}

interface FetchNetworkError {
  readonly kind: 'network';
}

type FetchOutcome = FetchResponse | FetchTimeout | FetchNetworkError;

type PollStep =
  | { readonly kind: 'retry'; readonly reason: ReleasePendingReason }
  | { readonly kind: 'final'; readonly result: ReleaseVerificationResult };

interface VerifiedDeploymentFacts {
  readonly target: PagesReleaseTarget;
  readonly revision: string;
  readonly deployEndedAt: string;
}

type DeploymentStep =
  | { readonly kind: 'retry'; readonly reason: ReleasePendingReason }
  | { readonly kind: 'final'; readonly result: ReleaseVerificationResult }
  | { readonly kind: 'verified'; readonly facts: VerifiedDeploymentFacts };

interface ResolvedPagesRequest {
  readonly accountId: string;
  readonly projectName: string;
  readonly deploymentId: string;
  readonly expectedVersion: string;
  readonly action: ReleaseAction;
  readonly rollbackActivation: PagesRollbackActivation | undefined;
  readonly candidateTargets: readonly PagesReleaseTarget[];
}

type RequestResolution =
  | { readonly ok: false; readonly reason: ReleaseRejectionReason }
  | { readonly ok: true; readonly resolved: ResolvedPagesRequest };

function normalizeApiBaseUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '') return undefined;
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return undefined;
  }
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isValidApiToken(value: string): boolean {
  return (
    value.length >= 1 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value)
  );
}

function resolvePagesOptions(
  options: PagesVerifierOptions,
): ResolvedPagesOptions {
  const issues: string[] = [];
  const apiBaseUrl = normalizeApiBaseUrl(
    options.apiBaseUrl ?? PAGES_API_BASE_URL,
  );
  if (apiBaseUrl === undefined) issues.push('invalid_api_base_url');
  const requestTimeoutMs =
    options.requestTimeoutMs ?? PAGES_REQUEST_TIMEOUT_MS;
  if (!isPositiveInteger(requestTimeoutMs)) {
    issues.push('invalid_request_timeout_ms');
  }
  const pollIntervalMs = options.pollIntervalMs ?? PAGES_POLL_INTERVAL_MS;
  if (!isPositiveInteger(pollIntervalMs)) {
    issues.push('invalid_poll_interval_ms');
  }
  const deadlineMs = options.deadlineMs ?? PAGES_POLL_DEADLINE_MS;
  if (!isPositiveInteger(deadlineMs)) {
    issues.push('invalid_deadline_ms');
  }
  if (issues.length > 0 || apiBaseUrl === undefined) {
    throw new PagesReleaseConfigError(
      issues.length > 0 ? issues : ['invalid_api_base_url'],
    );
  }
  return {
    apiToken: options.apiToken,
    apiBaseUrl,
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    requestTimeoutMs,
    pollIntervalMs,
    deadlineMs,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? ((ms: number) => delay(ms)),
  };
}

async function fetchPagesJson(
  options: ResolvedPagesOptions,
  url: URL,
  timeoutMs: number,
): Promise<FetchOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutOutcome = new Promise<FetchOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timeout' });
    }, timeoutMs);
  });
  const requestOutcome = (async (): Promise<FetchOutcome> => {
    try {
      const response = await options.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.apiToken}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await response.text();
      return { kind: 'response', status: response.status, text };
    } catch {
      return { kind: 'network' };
    }
  })();
  try {
    return await Promise.race([requestOutcome, timeoutOutcome]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parseJsonBody(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (text.length > MAX_PAGES_RESPONSE_BYTES) return { ok: false };
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function isRetryablePagesStatus(status: number): boolean {
  return (
    status === 404 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function retryStep(reason: ReleasePendingReason): PollStep {
  return { kind: 'retry', reason };
}

function rejectStep(reason: ReleaseRejectionReason): PollStep {
  return { kind: 'final', result: rejectedReleaseResult(reason) };
}

function classifyHttpFailure(outcome: FetchOutcome): PollStep | undefined {
  if (outcome.kind === 'timeout') return retryStep('timeout');
  if (outcome.kind === 'network') return retryStep('unavailable');
  if (outcome.status === 200) return undefined;
  if (outcome.status === 401 || outcome.status === 403) {
    return rejectStep('authentication_failed');
  }
  if (isRetryablePagesStatus(outcome.status)) {
    return retryStep('unavailable');
  }
  return rejectStep('host_rejected');
}

function evaluateStage(
  record: PagesDeploymentRecord,
  rollbackActivation: PagesRollbackActivation | undefined,
):
  | { readonly kind: 'ok'; readonly deployEndedAt: string }
  | { readonly kind: 'retry'; readonly reason: ReleasePendingReason }
  | { readonly kind: 'reject'; readonly reason: ReleaseRejectionReason } {
  if (record.is_skipped === true) {
    return { kind: 'reject', reason: 'unverified_status' };
  }
  const stage = record.latest_stage;
  if (stage === undefined || stage === null) {
    return { kind: 'reject', reason: 'invalid_record' };
  }
  if (PAGES_FAILED_STATUSES.some((status) => status === stage.status)) {
    return { kind: 'reject', reason: 'deployment_failed' };
  }
  if (stage.status === 'skipped') {
    return { kind: 'reject', reason: 'unverified_status' };
  }
  if (PAGES_INCOMPLETE_STAGES.some((name) => name === stage.name)) {
    const progressing =
      stage.status === 'success' ||
      PAGES_INCOMPLETE_STATUSES.some((status) => status === stage.status);
    return progressing
      ? { kind: 'retry', reason: 'incomplete' }
      : { kind: 'reject', reason: 'unverified_status' };
  }
  if (stage.name !== 'deploy') {
    return { kind: 'reject', reason: 'unverified_status' };
  }
  if (PAGES_INCOMPLETE_STATUSES.some((status) => status === stage.status)) {
    return { kind: 'retry', reason: 'incomplete' };
  }
  if (stage.status !== 'success') {
    return { kind: 'reject', reason: 'unverified_status' };
  }
  return validateDeployTimestamp(record, stage, rollbackActivation);
}

function validateDeployTimestamp(
  record: PagesDeploymentRecord,
  stage: NonNullable<PagesDeploymentRecord['latest_stage']>,
  rollbackActivation: PagesRollbackActivation | undefined,
):
  | { readonly kind: 'ok'; readonly deployEndedAt: string }
  | { readonly kind: 'reject'; readonly reason: ReleaseRejectionReason } {
  const deployEndedAt = normalizeReleaseTimestamp(stage.ended_on);
  if (deployEndedAt === undefined) {
    return { kind: 'reject', reason: 'invalid_completion_time' };
  }
  if (stage.started_on !== undefined && stage.started_on !== null) {
    const startedOn = normalizeReleaseTimestamp(stage.started_on);
    if (startedOn === undefined) {
      return { kind: 'reject', reason: 'invalid_record' };
    }
    if (Date.parse(deployEndedAt) < Date.parse(startedOn)) {
      return { kind: 'reject', reason: 'invalid_completion_time' };
    }
  }
  if (record.created_on !== undefined && record.created_on !== null) {
    const createdOn = normalizeReleaseTimestamp(record.created_on);
    if (createdOn === undefined) {
      return { kind: 'reject', reason: 'invalid_record' };
    }
    if (Date.parse(deployEndedAt) < Date.parse(createdOn)) {
      return { kind: 'reject', reason: 'invalid_completion_time' };
    }
  }
  if (
    rollbackActivation !== undefined &&
    Date.parse(rollbackActivation.activatedAt) < Date.parse(deployEndedAt)
  ) {
    return { kind: 'reject', reason: 'invalid_completion_time' };
  }
  return { kind: 'ok', deployEndedAt };
}

function evaluateDeploymentRecord(
  record: PagesDeploymentRecord,
  request: ResolvedPagesRequest,
): DeploymentStep {
  if (record.id !== request.deploymentId) {
    return rejectStep('mismatched_deployment');
  }
  if (
    record.project_name !== undefined &&
    record.project_name !== null &&
    record.project_name !== request.projectName
  ) {
    return rejectStep('mismatched_target');
  }
  const matchedTarget = request.candidateTargets.find(
    (target) => target.pagesEnvironment === record.environment,
  );
  if (matchedTarget === undefined) {
    return rejectStep('mismatched_target');
  }
  const triggerType = record.deployment_trigger?.type;
  if (
    triggerType === undefined ||
    !PAGES_ALLOWED_TRIGGERS.some((candidate) => candidate === triggerType)
  ) {
    return rejectStep('unverified_trigger');
  }
  const revision = normalizeFullRevision(
    record.deployment_trigger?.metadata?.commit_hash,
  );
  if (revision === undefined || revision !== request.expectedVersion) {
    return rejectStep('mismatched_revision');
  }
  const stageCheck = evaluateStage(record, request.rollbackActivation);
  if (stageCheck.kind === 'retry') return retryStep(stageCheck.reason);
  if (stageCheck.kind === 'reject') return rejectStep(stageCheck.reason);
  return {
    kind: 'verified',
    facts: {
      target: matchedTarget,
      revision,
      deployEndedAt: stageCheck.deployEndedAt,
    },
  };
}

function evaluateDeploymentOutcome(
  outcome: FetchOutcome,
  request: ResolvedPagesRequest,
): DeploymentStep {
  const failure = classifyHttpFailure(outcome);
  if (failure !== undefined) return failure;
  if (outcome.kind !== 'response') return retryStep('unavailable');
  const parsedBody = parseJsonBody(outcome.text);
  if (!parsedBody.ok) return rejectStep('invalid_record');
  const parsedEnvelope = pagesDeploymentEnvelopeSchema.safeParse(
    parsedBody.value,
  );
  if (
    !parsedEnvelope.success ||
    !parsedEnvelope.data.success ||
    parsedEnvelope.data.result === undefined ||
    parsedEnvelope.data.result === null
  ) {
    return rejectStep('invalid_record');
  }
  return evaluateDeploymentRecord(parsedEnvelope.data.result, request);
}

function evaluateProjectRecord(
  record: PagesProjectRecord,
  request: ResolvedPagesRequest,
  facts: VerifiedDeploymentFacts,
): PollStep {
  if (
    record.name !== undefined &&
    record.name !== null &&
    record.name !== request.projectName
  ) {
    return rejectStep('mismatched_target');
  }
  const canonical = record.canonical_deployment;
  if (canonical === undefined || canonical === null) {
    return rejectStep('unverified_status');
  }
  if (canonical.id !== request.deploymentId) {
    return rejectStep('mismatched_deployment');
  }
  if (
    canonical.environment !== undefined &&
    canonical.environment !== null &&
    canonical.environment !== 'production'
  ) {
    return rejectStep('mismatched_target');
  }
  const canonicalCommit = canonical.deployment_trigger?.metadata?.commit_hash;
  if (canonicalCommit !== undefined && canonicalCommit !== null) {
    const normalized = normalizeFullRevision(canonicalCommit);
    if (normalized === undefined || normalized !== facts.revision) {
      return rejectStep('mismatched_revision');
    }
  }
  return buildVerifiedStep(request, facts);
}

function evaluateProjectOutcome(
  outcome: FetchOutcome,
  request: ResolvedPagesRequest,
  facts: VerifiedDeploymentFacts,
): PollStep {
  const failure = classifyHttpFailure(outcome);
  if (failure !== undefined) return failure;
  if (outcome.kind !== 'response') return retryStep('unavailable');
  const parsedBody = parseJsonBody(outcome.text);
  if (!parsedBody.ok) return rejectStep('invalid_record');
  const parsedEnvelope = pagesProjectEnvelopeSchema.safeParse(parsedBody.value);
  if (
    !parsedEnvelope.success ||
    !parsedEnvelope.data.success ||
    parsedEnvelope.data.result === undefined ||
    parsedEnvelope.data.result === null
  ) {
    return rejectStep('invalid_record');
  }
  return evaluateProjectRecord(parsedEnvelope.data.result, request, facts);
}

function buildVerifiedStep(
  request: ResolvedPagesRequest,
  facts: VerifiedDeploymentFacts,
): PollStep {
  const isRollback =
    request.action === 'rollback' && request.rollbackActivation !== undefined;
  const release = createVerifiedRelease({
    event: 'deployment_succeeded',
    platform: 'cloudflare_pages',
    environment: facts.target.environment,
    service: facts.target.service,
    version: facts.revision,
    deploymentId: isRollback
      ? request.rollbackActivation.operationId
      : request.deploymentId,
    action: request.action,
    timestamp: isRollback
      ? request.rollbackActivation.activatedAt
      : facts.deployEndedAt,
  });
  return { kind: 'final', result: verifiedReleaseResult([release]) };
}

function normalizeRollbackActivation(
  activation: PagesRollbackActivation | undefined,
):
  | { readonly ok: true; readonly value: PagesRollbackActivation | undefined }
  | { readonly ok: false } {
  if (activation === undefined) return { ok: true, value: undefined };
  if (!PAGES_DEPLOYMENT_ID_PATTERN.test(activation.operationId)) {
    return { ok: false };
  }
  const activatedAt = normalizeReleaseTimestamp(activation.activatedAt);
  if (activatedAt === undefined) return { ok: false };
  return {
    ok: true,
    value: { operationId: activation.operationId, activatedAt },
  };
}

function hasValidRequestShape(request: PagesDeploymentRequest): boolean {
  if (!PAGES_ACCOUNT_ID_PATTERN.test(request.accountId)) return false;
  if (!PAGES_PROJECT_NAME_PATTERN.test(request.projectName)) return false;
  if (!PAGES_DEPLOYMENT_ID_PATTERN.test(request.deploymentId)) return false;
  if (
    request.pagesEnvironment !== undefined &&
    !PAGES_DEPLOYMENT_ENVIRONMENTS.some(
      (environment) => environment === request.pagesEnvironment,
    )
  ) {
    return false;
  }
  if (
    request.expectedEnvironment !== undefined &&
    !RELEASE_ENVIRONMENTS.some(
      (environment) => environment === request.expectedEnvironment,
    )
  ) {
    return false;
  }
  if (
    request.expectedService !== undefined &&
    !RELEASE_SERVICES.some((service) => service === request.expectedService)
  ) {
    return false;
  }
  if (
    request.expectedAction !== undefined &&
    !RELEASE_ACTIONS.some((action) => action === request.expectedAction)
  ) {
    return false;
  }
  return true;
}

function resolveDeploymentRequest(
  request: PagesDeploymentRequest,
  allTargets: readonly PagesReleaseTarget[],
  apiToken: string,
): RequestResolution {
  const expectedVersion = normalizeFullRevision(request.expectedVersion);
  const activation = normalizeRollbackActivation(request.rollbackActivation);
  if (
    !hasValidRequestShape(request) ||
    expectedVersion === undefined ||
    !activation.ok
  ) {
    return { ok: false, reason: 'invalid_request' };
  }
  if (!isValidApiToken(apiToken)) {
    return { ok: false, reason: 'invalid_credentials' };
  }
  if (request.embeddedVersion !== undefined) {
    const embedded = normalizeFullRevision(request.embeddedVersion);
    if (embedded === undefined || embedded !== expectedVersion) {
      return { ok: false, reason: 'mismatched_revision' };
    }
  }
  if (
    request.expectedAction === 'deploy' &&
    activation.value !== undefined
  ) {
    return { ok: false, reason: 'mismatched_action' };
  }
  if (
    request.expectedAction === 'rollback' &&
    activation.value === undefined
  ) {
    return { ok: false, reason: 'unverified_status' };
  }
  const action: ReleaseAction =
    activation.value !== undefined ? 'rollback' : 'deploy';
  if (
    action === 'rollback' &&
    activation.value !== undefined &&
    activation.value.operationId === request.deploymentId
  ) {
    return { ok: false, reason: 'mismatched_deployment' };
  }
  if (
    request.expectedService !== undefined &&
    request.expectedService !== 'neuton-front'
  ) {
    return { ok: false, reason: 'mismatched_target' };
  }
  const candidateTargets = allTargets.filter((target) => {
    if (target.accountId !== request.accountId) return false;
    if (target.projectName !== request.projectName) return false;
    if (
      request.pagesEnvironment !== undefined &&
      target.pagesEnvironment !== request.pagesEnvironment
    ) {
      return false;
    }
    if (
      request.expectedEnvironment !== undefined &&
      target.environment !== request.expectedEnvironment
    ) {
      return false;
    }
    if (action === 'rollback' && target.pagesEnvironment !== 'production') {
      return false;
    }
    return true;
  });
  if (candidateTargets.length === 0) {
    return { ok: false, reason: 'mismatched_target' };
  }
  return {
    ok: true,
    resolved: {
      accountId: request.accountId,
      projectName: request.projectName,
      deploymentId: request.deploymentId,
      expectedVersion,
      action,
      rollbackActivation: activation.value,
      candidateTargets,
    },
  };
}

export function createPagesReleaseVerifier(
  config: PagesReleaseConfig,
  options: PagesVerifierOptions,
): PagesReleaseVerifier {
  const parsedConfig = parsePagesReleaseConfig(config);
  const resolvedOptions = resolvePagesOptions(options);

  async function verifyCanonicalProduction(
    resolvedRequest: ResolvedPagesRequest,
    facts: VerifiedDeploymentFacts,
    projectUrl: URL,
    deadlineAt: number,
  ): Promise<PollStep> {
    const remaining = deadlineAt - resolvedOptions.now();
    if (remaining <= 0) return retryStep('timeout');
    const timeoutMs = Math.max(
      1,
      Math.min(resolvedOptions.requestTimeoutMs, remaining),
    );
    const outcome = await fetchPagesJson(
      resolvedOptions,
      projectUrl,
      timeoutMs,
    );
    return evaluateProjectOutcome(outcome, resolvedRequest, facts);
  }

  async function verifyDeployment(
    request: PagesDeploymentRequest,
  ): Promise<ReleaseVerificationResult> {
    const resolution = resolveDeploymentRequest(
      request,
      parsedConfig.targets,
      resolvedOptions.apiToken,
    );
    if (!resolution.ok) return rejectedReleaseResult(resolution.reason);
    const resolvedRequest = resolution.resolved;
    const projectPath = `accounts/${encodeURIComponent(resolvedRequest.accountId)}/pages/projects/${encodeURIComponent(resolvedRequest.projectName)}`;
    const deployUrl = new URL(
      `${projectPath}/deployments/${encodeURIComponent(resolvedRequest.deploymentId)}`,
      resolvedOptions.apiBaseUrl,
    );
    const projectUrl = new URL(projectPath, resolvedOptions.apiBaseUrl);
    const deadlineAt = resolvedOptions.now() + resolvedOptions.deadlineMs;
    let lastRetry: ReleasePendingReason = 'timeout';
    for (;;) {
      const current = resolvedOptions.now();
      if (current >= deadlineAt) return pendingReleaseResult(lastRetry);
      const attemptTimeout = Math.max(
        1,
        Math.min(resolvedOptions.requestTimeoutMs, deadlineAt - current),
      );
      const outcome = await fetchPagesJson(
        resolvedOptions,
        deployUrl,
        attemptTimeout,
      );
      const deployStep = evaluateDeploymentOutcome(outcome, resolvedRequest);
      let step: PollStep;
      if (deployStep.kind === 'verified') {
        step =
          deployStep.facts.target.pagesEnvironment === 'production'
            ? await verifyCanonicalProduction(
                resolvedRequest,
                deployStep.facts,
                projectUrl,
                deadlineAt,
              )
            : buildVerifiedStep(resolvedRequest, deployStep.facts);
      } else {
        step = deployStep;
      }
      if (step.kind === 'final') return step.result;
      lastRetry = step.reason;
      const remaining = deadlineAt - resolvedOptions.now();
      if (remaining <= 0) return pendingReleaseResult(lastRetry);
      await resolvedOptions.sleep(
        Math.min(resolvedOptions.pollIntervalMs, remaining),
      );
    }
  }

  return { verifyDeployment };
}
