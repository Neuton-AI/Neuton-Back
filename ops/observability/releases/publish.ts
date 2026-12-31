import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type {
  TelemetryEvent,
  TrustedEventContext,
} from '../../../src/lib/logger/events.js';
import { validateEvent } from '../../../src/lib/logger/validate.js';
import {
  type VerifiedRelease,
  createVerifiedRelease,
  releaseDedupeKey,
} from './contract.js';
import type { ReleaseDedupeStore } from './dedupe.js';

export const DEFAULT_OTLP_RELEASE_TIMEOUT_MS = 3_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type OtlpAttributeValue =
  | { readonly stringValue: string }
  | { readonly intValue: string };

export interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAttributeValue;
}

export interface OtlpExportLogsRequest {
  readonly resourceLogs: readonly [
    {
      readonly resource: {
        readonly attributes: readonly OtlpKeyValue[];
      };
      readonly scopeLogs: readonly [
        {
          readonly scope: {
            readonly name: 'neuton.observability.release';
            readonly version: '1';
          };
          readonly logRecords: readonly [
            {
              readonly timeUnixNano: string;
              readonly observedTimeUnixNano: string;
              readonly severityNumber: 9;
              readonly severityText: 'INFO';
              readonly body: { readonly stringValue: string };
              readonly attributes: readonly OtlpKeyValue[];
            },
          ];
        },
      ];
    },
  ];
}

export type ReleasePublishStatus =
  | 'published'
  | 'duplicate'
  | 'delivery_failed'
  | 'invalid_config';

export type ReleasePublishFailureReason =
  | 'invalid_endpoint'
  | 'invalid_credentials'
  | 'http_error'
  | 'redirect_blocked'
  | 'timeout'
  | 'network_error';

export interface ReleaseMarkerResult {
  readonly key: string;
  readonly service: VerifiedRelease['service'];
  readonly environment: VerifiedRelease['environment'];
  readonly platform: VerifiedRelease['platform'];
  readonly deploymentId: string;
  readonly action: VerifiedRelease['action'];
  readonly version: string;
  readonly timestamp: string;
  readonly status: ReleasePublishStatus;
  readonly failureReason?: ReleasePublishFailureReason;
  readonly httpStatus?: number;
}

export interface ReleasePublishSummary {
  readonly published: number;
  readonly duplicates: number;
  readonly failed: number;
  readonly results: readonly ReleaseMarkerResult[];
}

export interface OtlpReleasePublisherOptions {
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class ReleasePublishConfigError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`invalid OTLP release publisher configuration: ${code}`);
    this.name = 'ReleasePublishConfigError';
    this.code = code;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function resolveOtlpLogsEndpoint(rawEndpoint: string): URL {
  const trimmed = rawEndpoint.trim();
  if (!trimmed) {
    throw new ReleasePublishConfigError('empty_endpoint');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ReleasePublishConfigError('invalid_endpoint_url');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ReleasePublishConfigError('unsafe_endpoint_url');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new ReleasePublishConfigError('insecure_endpoint_url');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (!normalizedPath.endsWith('/v1/logs')) {
    parsed.pathname = `${normalizedPath}/v1/logs`;
  }
  return parsed;
}

function normalizeAuthorizationHeader(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 4_096 ||
    /[\r\n]/.test(trimmed) ||
    !/^(?:Basic|Bearer)\s+\S+$/i.test(trimmed)
  ) {
    throw new ReleasePublishConfigError('invalid_authorization_header');
  }
  return trimmed;
}

function toUnixNanoString(epochMs: number): string {
  const wholeMs = BigInt(Math.max(0, Math.floor(epochMs)));
  return (wholeMs * 1_000_000n).toString();
}

export function buildReleaseEvent(
  release: VerifiedRelease,
): TelemetryEvent {
  const verified = createVerifiedRelease(release);
  const context: TrustedEventContext = {
    service: verified.service,
    environment: verified.environment,
    version: verified.version,
    entryPoint: 'release',
  };
  const result = validateEvent(
    {
      timestamp: verified.timestamp,
      level: 'info',
      event: 'deployment_succeeded',
      deploymentId: verified.deploymentId,
      action: verified.action,
      platform: verified.platform,
    },
    context,
  );
  if (!result.ok) {
    throw new ReleasePublishConfigError(`invalid_event:${result.rejectionReason}`);
  }
  return result.event;
}

export function buildOtlpReleasePayload(
  release: VerifiedRelease,
  observedAtMs: number,
): OtlpExportLogsRequest {
  const verified = createVerifiedRelease(release);
  const validatedEvent = buildReleaseEvent(verified);
  const eventEpochMs = Date.parse(verified.timestamp);
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: ATTR_SERVICE_NAME, value: { stringValue: verified.service } },
            {
              key: ATTR_SERVICE_VERSION,
              value: { stringValue: verified.version },
            },
            {
              key: ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
              value: { stringValue: verified.environment },
            },
          ],
        },
        scopeLogs: [
          {
            scope: {
              name: 'neuton.observability.release',
              version: '1',
            },
            logRecords: [
              {
                timeUnixNano: toUnixNanoString(eventEpochMs),
                observedTimeUnixNano: toUnixNanoString(observedAtMs),
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: JSON.stringify(validatedEvent) },
                attributes: [
                  { key: 'event', value: { stringValue: 'deployment_succeeded' } },
                  { key: 'entryPoint', value: { stringValue: 'release' } },
                  { key: 'platform', value: { stringValue: verified.platform } },
                  { key: 'action', value: { stringValue: verified.action } },
                  {
                    key: 'deploymentId',
                    value: { stringValue: verified.deploymentId },
                  },
                  { key: 'service', value: { stringValue: verified.service } },
                  {
                    key: 'environment',
                    value: { stringValue: verified.environment },
                  },
                  { key: 'version', value: { stringValue: verified.version } },
                  {
                    key: 'schemaVersion',
                    value: { intValue: String(validatedEvent.schemaVersion) },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

interface DeliveryOutcome {
  readonly ok: boolean;
  readonly failureReason?: ReleasePublishFailureReason;
  readonly httpStatus?: number;
}

async function postOtlpLogRecord(
  endpoint: URL,
  authorizationHeader: string,
  payload: OtlpExportLogsRequest,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<DeliveryOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authorizationHeader,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        failureReason: 'redirect_blocked',
        httpStatus: response.status,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        failureReason: 'http_error',
        httpStatus: response.status,
      };
    }
    return { ok: true, httpStatus: response.status };
  } catch (error) {
    if (controller.signal.aborted) {
      return { ok: false, failureReason: 'timeout' };
    }
    const cause =
      error instanceof Error && 'cause' in error ? error.cause : undefined;
    const detail = [
      error instanceof Error ? error.message : '',
      cause instanceof Error ? cause.message : '',
    ]
      .join(' ')
      .toLowerCase();
    if (detail.includes('redirect')) {
      return { ok: false, failureReason: 'redirect_blocked' };
    }
    return { ok: false, failureReason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export interface ReleasePublisher {
  publishAll(
    releases: readonly VerifiedRelease[],
    dedupe?: ReleaseDedupeStore,
  ): Promise<ReleasePublishSummary>;
}

export function createOtlpReleasePublisher(
  options: OtlpReleasePublisherOptions,
): ReleasePublisher {
  const endpoint = resolveOtlpLogsEndpoint(options.endpoint);
  const authorizationHeader = normalizeAuthorizationHeader(
    options.authorizationHeader,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_OTLP_RELEASE_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new ReleasePublishConfigError('invalid_timeout');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());

  async function publishAll(
    releases: readonly VerifiedRelease[],
    dedupe?: ReleaseDedupeStore,
  ): Promise<ReleasePublishSummary> {
    const results: ReleaseMarkerResult[] = [];
    let published = 0;
    let duplicates = 0;
    let failed = 0;

    for (const candidate of releases) {
      const release = createVerifiedRelease(candidate);
      const key = releaseDedupeKey(release);
      if (dedupe?.has(release)) {
        duplicates += 1;
        results.push({
          key,
          service: release.service,
          environment: release.environment,
          platform: release.platform,
          deploymentId: release.deploymentId,
          action: release.action,
          version: release.version,
          timestamp: release.timestamp,
          status: 'duplicate',
        });
        continue;
      }

      const payload = buildOtlpReleasePayload(release, now());
      const outcome = await postOtlpLogRecord(
        endpoint,
        authorizationHeader,
        payload,
        timeoutMs,
        fetchImpl,
      );
      if (outcome.ok) {
        dedupe?.record(release, 'delivered');
        published += 1;
        results.push({
          key,
          service: release.service,
          environment: release.environment,
          platform: release.platform,
          deploymentId: release.deploymentId,
          action: release.action,
          version: release.version,
          timestamp: release.timestamp,
          status: 'published',
          ...(outcome.httpStatus !== undefined && {
            httpStatus: outcome.httpStatus,
          }),
        });
      } else {
        // Best-effort delivery: never throw, never replay dropped records.
        dedupe?.record(release, 'dropped');
        failed += 1;
        results.push({
          key,
          service: release.service,
          environment: release.environment,
          platform: release.platform,
          deploymentId: release.deploymentId,
          action: release.action,
          version: release.version,
          timestamp: release.timestamp,
          status: 'delivery_failed',
          ...(outcome.failureReason !== undefined && {
            failureReason: outcome.failureReason,
          }),
          ...(outcome.httpStatus !== undefined && {
            httpStatus: outcome.httpStatus,
          }),
        });
      }
    }

    return { published, duplicates, failed, results };
  }

  return { publishAll };
}
