import { z } from 'zod';

export const RELEASE_PLATFORMS = ['render', 'cloudflare_pages'] as const;
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];

export const RELEASE_SERVICES = [
  'neuton-api',
  'neuton-worker',
  'neuton-front',
] as const;
export type ReleaseService = (typeof RELEASE_SERVICES)[number];

export const RELEASE_ENVIRONMENTS = [
  'development',
  'test',
  'preview',
  'staging',
  'production',
] as const;
export type ReleaseEnvironment = (typeof RELEASE_ENVIRONMENTS)[number];

export const RELEASE_ACTIONS = ['deploy', 'rollback'] as const;
export type ReleaseAction = (typeof RELEASE_ACTIONS)[number];

export const RELEASE_PENDING_REASONS = [
  'incomplete',
  'unavailable',
  'timeout',
] as const;
export type ReleasePendingReason = (typeof RELEASE_PENDING_REASONS)[number];

export const RELEASE_REJECTION_REASONS = [
  'invalid_request',
  'invalid_credentials',
  'authentication_failed',
  'host_rejected',
  'invalid_record',
  'mismatched_target',
  'mismatched_deployment',
  'mismatched_revision',
  'mismatched_action',
  'unverified_status',
  'unverified_trigger',
  'deployment_failed',
  'invalid_completion_time',
] as const;
export type ReleaseRejectionReason = (typeof RELEASE_REJECTION_REASONS)[number];

const FULL_REVISION_PATTERN = /^[0-9a-f]{40}$/;
const RELEASE_DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|([+-])(\d{2}):(\d{2}))$/;
const FRACTION_SUFFIX_PATTERN = /^(\d{1,9})(Z|[+-]\d{2}:\d{2})$/;

export function normalizeFullRevision(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length !== 40) return undefined;
  const normalized = trimmed.toLowerCase();
  return FULL_REVISION_PATTERN.test(normalized) ? normalized : undefined;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

export function normalizeReleaseTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  let timestampText = text;
  let fraction = '';
  const dotIndex = text.indexOf('.');
  if (dotIndex !== -1) {
    const suffix = FRACTION_SUFFIX_PATTERN.exec(text.slice(dotIndex + 1));
    const digits = suffix?.[1];
    const suffixZone = suffix?.[2];
    if (digits === undefined || suffixZone === undefined) return undefined;
    fraction = digits;
    timestampText = `${text.slice(0, dotIndex)}${suffixZone}`;
  }
  const match = ISO_TIMESTAMP_PATTERN.exec(timestampText);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const zone = match[7];
  if (year < 1970 || month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const millis = Number(`${fraction}000`.slice(0, 3));
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const offsetSign = match[8] === '-' ? -1 : 1;
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = offsetSign * (offsetHour * 60 + offsetMinute);
  }
  const epoch =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) -
    offsetMinutes * 60_000;
  const date = new Date(epoch);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export const verifiedReleaseSchema = z.strictObject({
  event: z.literal('deployment_succeeded'),
  platform: z.enum(RELEASE_PLATFORMS),
  environment: z.enum(RELEASE_ENVIRONMENTS),
  service: z.enum(RELEASE_SERVICES),
  version: z.string().regex(FULL_REVISION_PATTERN),
  deploymentId: z.string().regex(RELEASE_DEPLOYMENT_ID_PATTERN),
  action: z.enum(RELEASE_ACTIONS),
  timestamp: z.iso.datetime(),
});
export type VerifiedRelease = z.infer<typeof verifiedReleaseSchema>;

export type ReleaseVerificationResult =
  | { readonly outcome: 'verified'; readonly releases: readonly VerifiedRelease[] }
  | { readonly outcome: 'pending'; readonly reason: ReleasePendingReason }
  | { readonly outcome: 'rejected'; readonly reason: ReleaseRejectionReason };

export class ReleaseContractError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`invalid verified release: ${code}`);
    this.name = 'ReleaseContractError';
    this.code = code;
  }
}

export function createVerifiedRelease(input: unknown): VerifiedRelease {
  const parsed = verifiedReleaseSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const code = issue
      ? `${issue.path.join('.') || 'release'}:${issue.code}`
      : 'invalid';
    throw new ReleaseContractError(code);
  }
  return parsed.data;
}

export function verifiedReleaseResult(
  releases: readonly VerifiedRelease[],
): ReleaseVerificationResult {
  if (releases.length === 0) {
    throw new ReleaseContractError('empty_release_set');
  }
  const validated = releases.map((release) => createVerifiedRelease(release));
  const keys = new Set(validated.map((release) => releaseDedupeKey(release)));
  if (keys.size !== validated.length) {
    throw new ReleaseContractError('duplicate_release');
  }
  return { outcome: 'verified', releases: validated };
}

export function pendingReleaseResult(
  reason: ReleasePendingReason,
): ReleaseVerificationResult {
  return { outcome: 'pending', reason };
}

export function rejectedReleaseResult(
  reason: ReleaseRejectionReason,
): ReleaseVerificationResult {
  return { outcome: 'rejected', reason };
}

export function releaseDedupeKey(
  release: Pick<
    VerifiedRelease,
    'platform' | 'environment' | 'service' | 'deploymentId'
  >,
): string {
  return [
    release.platform,
    release.environment,
    release.service,
    release.deploymentId,
  ].join('/');
}
