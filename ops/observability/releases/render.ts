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
  VerifiedRelease,
} from './contract.js';

export const RENDER_API_BASE_URL = 'https://api.render.com/v1/';
export const RENDER_REQUEST_TIMEOUT_MS = 5_000;
export const RENDER_POLL_INTERVAL_MS = 5_000;
export const RENDER_POLL_DEADLINE_MS = 120_000;
const MAX_RENDER_RESPONSE_BYTES = 65_536;

const RENDER_SERVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RENDER_DEPLOY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const RENDER_DEPLOY_INCOMPLETE_STATUSES = [
  'created',
  'build_in_progress',
  'update_in_progress',
  'pre_deploy_in_progress',
] as const;
const RENDER_DEPLOY_FAILED_STATUSES = [
  'failed',
  'build_failed',
  'update_failed',
  'pre_deploy_failed',
  'canceled',
  'deactivated',
] as const;
const RENDER_DEPLOY_TRIGGERS = [
  'auto_deploy',
  'deploy_hook',
  'api',
  'dashboard',
  'manual',
] as const;

const renderTargetSchema = z.strictObject({
  serviceId: z.string().regex(RENDER_SERVICE_ID_PATTERN),
  environment: z.enum(RELEASE_ENVIRONMENTS),
  services: z.array(z.enum(RELEASE_SERVICES)).min(1).max(2),
});
const renderConfigSchema = z.strictObject({
  targets: z.array(renderTargetSchema).min(1),
});
const renderCommitSchema = z.object({ id: z.string().nullish() });
const renderDeploySchema = z.object({
  id: z.string(),
  status: z.string(),
  trigger: z.string(),
  commit: renderCommitSchema.nullish(),
  serviceId: z.string().nullish(),
  service: z.object({ id: z.string().nullish() }).nullish(),
  createdAt: z.string().nullish(),
  finishedAt: z.string().nullish(),
});
type RenderDeployRecord = z.infer<typeof renderDeploySchema>;

export interface RenderReleaseTarget {
  readonly serviceId: string;
  readonly environment: ReleaseEnvironment;
  readonly services: readonly ReleaseService[];
}

export interface RenderReleaseConfig {
  readonly targets: readonly RenderReleaseTarget[];
}

export class RenderReleaseConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    const bounded = [...new Set(issues)];
    super(`invalid Render release configuration: ${bounded.join(', ')}`);
    this.name = 'RenderReleaseConfigError';
    this.issues = bounded;
  }
}

export function parseRenderReleaseConfig(input: unknown): RenderReleaseConfig {
  const parsed = renderConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new RenderReleaseConfigError(['invalid_config']);
  }
  const issues: string[] = [];
  const serviceIds = new Set<string>();
  const serviceTargets = new Set<string>();
  const targets: RenderReleaseTarget[] = [];
  for (const target of parsed.data.targets) {
    if (serviceIds.has(target.serviceId)) issues.push('duplicate_service_id');
    serviceIds.add(target.serviceId);
    const services: ReleaseService[] = [];
    for (const service of target.services) {
      if (service === 'neuton-front') {
        issues.push('frontend_service_on_render');
        continue;
      }
      if (services.includes(service)) issues.push('duplicate_service');
      const targetKey = `${target.environment}/${service}`;
      if (serviceTargets.has(targetKey)) {
        issues.push('duplicate_service_target');
      }
      serviceTargets.add(targetKey);
      services.push(service);
    }
    targets.push({
      serviceId: target.serviceId,
      environment: target.environment,
      services,
    });
  }
  if (issues.length > 0) throw new RenderReleaseConfigError(issues);
  return { targets };
}

export type RenderFetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface RenderVerifierOptions {
  readonly apiKey: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: RenderFetch;
  readonly requestTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly deadlineMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface RenderDeploymentRequest {
  readonly serviceId: string;
  readonly deployId: string;
  readonly expectedVersion: string;
  readonly expectedEnvironment?: ReleaseEnvironment;
  readonly expectedService?: ReleaseService;
  readonly expectedAction?: ReleaseAction;
}

export interface RenderReleaseVerifier {
  verifyDeployment(
    request: RenderDeploymentRequest,
  ): Promise<ReleaseVerificationResult>;
}

interface ResolvedRenderOptions {
  readonly apiKey: string;
  readonly apiBaseUrl: URL;
  readonly fetchImpl: RenderFetch;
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

type ResolvedDeploymentRequest =
  | { readonly ok: false; readonly reason: ReleaseRejectionReason }
  | {
      readonly ok: true;
      readonly target: RenderReleaseTarget;
      readonly expectedVersion: string;
    };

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

function isValidApiKey(value: string): boolean {
  return (
    value.length >= 1 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value)
  );
}

function resolveRenderOptions(
  options: RenderVerifierOptions,
): ResolvedRenderOptions {
  const issues: string[] = [];
  const apiBaseUrl = normalizeApiBaseUrl(
    options.apiBaseUrl ?? RENDER_API_BASE_URL,
  );
  if (apiBaseUrl === undefined) issues.push('invalid_api_base_url');
  const requestTimeoutMs =
    options.requestTimeoutMs ?? RENDER_REQUEST_TIMEOUT_MS;
  if (!isPositiveInteger(requestTimeoutMs)) {
    issues.push('invalid_request_timeout_ms');
  }
  const pollIntervalMs = options.pollIntervalMs ?? RENDER_POLL_INTERVAL_MS;
  if (!isPositiveInteger(pollIntervalMs)) {
    issues.push('invalid_poll_interval_ms');
  }
  const deadlineMs = options.deadlineMs ?? RENDER_POLL_DEADLINE_MS;
  if (!isPositiveInteger(deadlineMs)) {
    issues.push('invalid_deadline_ms');
  }
  if (issues.length > 0 || apiBaseUrl === undefined) {
    throw new RenderReleaseConfigError(
      issues.length > 0 ? issues : ['invalid_api_base_url'],
    );
  }
  return {
    apiKey: options.apiKey,
    apiBaseUrl,
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    requestTimeoutMs,
    pollIntervalMs,
    deadlineMs,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? ((ms: number) => delay(ms)),
  };
}

async function fetchRenderDeploy(
  options: ResolvedRenderOptions,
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
          Authorization: `Bearer ${options.apiKey}`,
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
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function resolveRenderAction(trigger: string): ReleaseAction | undefined {
  if (trigger === 'rollback') return 'rollback';
  if (RENDER_DEPLOY_TRIGGERS.some((candidate) => candidate === trigger)) {
    return 'deploy';
  }
  return undefined;
}

function retryStep(reason: ReleasePendingReason): PollStep {
  return { kind: 'retry', reason };
}

function rejectStep(reason: ReleaseRejectionReason): PollStep {
  return { kind: 'final', result: rejectedReleaseResult(reason) };
}

function evaluateRenderRecord(
  record: RenderDeployRecord,
  target: RenderReleaseTarget,
  deployId: string,
  expectedVersion: string,
  expectedAction: ReleaseAction | undefined,
): PollStep {
  if (record.id !== deployId) return rejectStep('mismatched_deployment');
  const recordServiceId = record.serviceId ?? record.service?.id ?? undefined;
  if (recordServiceId !== undefined && recordServiceId !== target.serviceId) {
    return rejectStep('mismatched_target');
  }
  const action = resolveRenderAction(record.trigger);
  if (action === undefined) return rejectStep('unverified_trigger');
  if (expectedAction !== undefined && action !== expectedAction) {
    return rejectStep('mismatched_action');
  }
  const revision = normalizeFullRevision(record.commit?.id);
  if (revision === undefined || revision !== expectedVersion) {
    return rejectStep('mismatched_revision');
  }
  const incomplete = RENDER_DEPLOY_INCOMPLETE_STATUSES.some(
    (status) => status === record.status,
  );
  if (incomplete) return retryStep('incomplete');
  if (record.status !== 'live') {
    const failed = RENDER_DEPLOY_FAILED_STATUSES.some(
      (status) => status === record.status,
    );
    return rejectStep(failed ? 'deployment_failed' : 'unverified_status');
  }
  const timestamp = normalizeReleaseTimestamp(record.finishedAt);
  if (timestamp === undefined) return rejectStep('invalid_completion_time');
  if (record.createdAt !== undefined && record.createdAt !== null) {
    const createdAt = normalizeReleaseTimestamp(record.createdAt);
    if (createdAt === undefined) return rejectStep('invalid_record');
    if (Date.parse(timestamp) < Date.parse(createdAt)) {
      return rejectStep('invalid_completion_time');
    }
  }
  const releases: VerifiedRelease[] = target.services.map((service) =>
    createVerifiedRelease({
      event: 'deployment_succeeded',
      platform: 'render',
      environment: target.environment,
      service,
      version: revision,
      deploymentId: deployId,
      action,
      timestamp,
    }),
  );
  return { kind: 'final', result: verifiedReleaseResult(releases) };
}

function evaluateRenderBody(
  text: string,
  target: RenderReleaseTarget,
  deployId: string,
  expectedVersion: string,
  expectedAction: ReleaseAction | undefined,
): PollStep {
  if (text.length > MAX_RENDER_RESPONSE_BYTES) {
    return rejectStep('invalid_record');
  }
  const parsedBody = parseJsonBody(text);
  if (!parsedBody.ok) return rejectStep('invalid_record');
  const parsedRecord = renderDeploySchema.safeParse(parsedBody.value);
  if (!parsedRecord.success) return rejectStep('invalid_record');
  return evaluateRenderRecord(
    parsedRecord.data,
    target,
    deployId,
    expectedVersion,
    expectedAction,
  );
}

function isRetryableRenderStatus(status: number): boolean {
  return (
    status === 404 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function evaluateFetchOutcome(
  outcome: FetchOutcome,
  target: RenderReleaseTarget,
  deployId: string,
  expectedVersion: string,
  expectedAction: ReleaseAction | undefined,
): PollStep {
  if (outcome.kind === 'timeout') return retryStep('timeout');
  if (outcome.kind === 'network') return retryStep('unavailable');
  if (outcome.status === 200) {
    return evaluateRenderBody(
      outcome.text,
      target,
      deployId,
      expectedVersion,
      expectedAction,
    );
  }
  if (outcome.status === 401 || outcome.status === 403) {
    return rejectStep('authentication_failed');
  }
  if (isRetryableRenderStatus(outcome.status)) {
    return retryStep('unavailable');
  }
  return rejectStep('host_rejected');
}

function resolveDeploymentRequest(
  request: RenderDeploymentRequest,
  target: RenderReleaseTarget | undefined,
  apiKey: string,
): ResolvedDeploymentRequest {
  const expectedVersion = normalizeFullRevision(request.expectedVersion);
  if (
    !RENDER_SERVICE_ID_PATTERN.test(request.serviceId) ||
    !RENDER_DEPLOY_ID_PATTERN.test(request.deployId) ||
    expectedVersion === undefined ||
    (request.expectedEnvironment !== undefined &&
      !RELEASE_ENVIRONMENTS.some(
        (environment) => environment === request.expectedEnvironment,
      )) ||
    (request.expectedService !== undefined &&
      !RELEASE_SERVICES.some((service) => service === request.expectedService)) ||
    (request.expectedAction !== undefined &&
      !RELEASE_ACTIONS.some((action) => action === request.expectedAction))
  ) {
    return { ok: false, reason: 'invalid_request' };
  }
  if (!isValidApiKey(apiKey)) {
    return { ok: false, reason: 'invalid_credentials' };
  }
  if (target === undefined) {
    return { ok: false, reason: 'mismatched_target' };
  }
  if (
    request.expectedEnvironment !== undefined &&
    request.expectedEnvironment !== target.environment
  ) {
    return { ok: false, reason: 'mismatched_target' };
  }
  if (
    request.expectedService !== undefined &&
    !target.services.includes(request.expectedService)
  ) {
    return { ok: false, reason: 'mismatched_target' };
  }
  return { ok: true, target, expectedVersion };
}

export function createRenderReleaseVerifier(
  config: RenderReleaseConfig,
  options: RenderVerifierOptions,
): RenderReleaseVerifier {
  const parsedConfig = parseRenderReleaseConfig(config);
  const resolved = resolveRenderOptions(options);
  const targetsByServiceId = new Map<string, RenderReleaseTarget>();
  for (const target of parsedConfig.targets) {
    targetsByServiceId.set(target.serviceId, target);
  }

  async function verifyDeployment(
    request: RenderDeploymentRequest,
  ): Promise<ReleaseVerificationResult> {
    const deployment = resolveDeploymentRequest(
      request,
      targetsByServiceId.get(request.serviceId),
      resolved.apiKey,
    );
    if (!deployment.ok) return rejectedReleaseResult(deployment.reason);
    const url = new URL(
      `services/${encodeURIComponent(request.serviceId)}/deploys/${encodeURIComponent(request.deployId)}`,
      resolved.apiBaseUrl,
    );
    const deadlineAt = resolved.now() + resolved.deadlineMs;
    let lastRetry: ReleasePendingReason = 'timeout';
    for (;;) {
      const current = resolved.now();
      if (current >= deadlineAt) return pendingReleaseResult(lastRetry);
      const attemptTimeout = Math.max(
        1,
        Math.min(resolved.requestTimeoutMs, deadlineAt - current),
      );
      const outcome = await fetchRenderDeploy(resolved, url, attemptTimeout);
      const step = evaluateFetchOutcome(
        outcome,
        deployment.target,
        request.deployId,
        deployment.expectedVersion,
        request.expectedAction,
      );
      if (step.kind === 'final') return step.result;
      lastRetry = step.reason;
      const remaining = deadlineAt - resolved.now();
      if (remaining <= 0) return pendingReleaseResult(lastRetry);
      await resolved.sleep(Math.min(resolved.pollIntervalMs, remaining));
    }
  }

  return { verifyDeployment };
}
