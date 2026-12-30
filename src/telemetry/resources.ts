import { randomUUID } from 'node:crypto';
import {
  type Resource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

export const APPROVED_TELEMETRY_SERVICES = [
  'neuton-api',
  'neuton-worker',
] as const;

export const APPROVED_TELEMETRY_ENVIRONMENTS = [
  'development',
  'test',
  'preview',
  'staging',
  'production',
] as const;

export const APPROVED_RESOURCE_ATTRIBUTE_KEYS = [
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
] as const;

export type TelemetryServiceName = (typeof APPROVED_TELEMETRY_SERVICES)[number];
export type TelemetryEnvironment =
  (typeof APPROVED_TELEMETRY_ENVIRONMENTS)[number];

export interface TelemetryResourceOptions {
  readonly serviceName?: TelemetryServiceName;
  readonly environment?: TelemetryEnvironment;
  readonly version?: string;
  readonly instanceId?: string;
  readonly processId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
}

export interface TelemetryIdentity {
  readonly serviceName: TelemetryServiceName;
  readonly environment: TelemetryEnvironment;
  readonly version: string;
  readonly instanceId?: string;
  readonly processId: string;
  readonly serviceInstanceId: string;
}

const SAFE_VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const SAFE_INSTANCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_ENTRY_PATTERN = /(?:^|[/\\])worker\.[cm]?[jt]s$/i;
const API_ENTRY_PATTERN = /(?:^|[/\\])index\.[cm]?[jt]s$/i;

function parseServiceName(
  value: string | undefined,
): TelemetryServiceName | undefined {
  const trimmed = value?.trim();
  if (trimmed === 'neuton-api' || trimmed === 'neuton-worker') {
    return trimmed;
  }
  return undefined;
}

function parseEnvironment(
  value: string | undefined,
): TelemetryEnvironment | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  switch (trimmed) {
    case 'development':
    case 'test':
    case 'preview':
    case 'staging':
    case 'production':
      return trimmed;
    default:
      return undefined;
  }
}

function parseSafePattern(
  value: string | undefined,
  pattern: RegExp,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !pattern.test(trimmed)) return undefined;
  return trimmed;
}

export function resolveTelemetryServiceName(
  options?: Pick<TelemetryResourceOptions, 'serviceName' | 'env' | 'argv'>,
): TelemetryServiceName {
  if (options?.serviceName) return options.serviceName;
  const sourceEnv = options?.env ?? process.env;
  const configured = parseServiceName(sourceEnv.NEUTON_SERVICE_NAME);
  if (configured) return configured;
  const entry = (options?.argv ?? process.argv)[1];
  if (entry) {
    if (WORKER_ENTRY_PATTERN.test(entry)) return 'neuton-worker';
    if (API_ENTRY_PATTERN.test(entry)) return 'neuton-api';
  }
  return 'neuton-api';
}

export function resolveTelemetryEnvironment(
  options?: Pick<TelemetryResourceOptions, 'environment' | 'env'>,
): TelemetryEnvironment {
  if (options?.environment) return options.environment;
  const sourceEnv = options?.env ?? process.env;
  return (
    parseEnvironment(sourceEnv.NEUTON_DEPLOYMENT_ENVIRONMENT) ??
    parseEnvironment(sourceEnv.LOG_ENV) ??
    parseEnvironment(sourceEnv.NODE_ENV) ??
    'development'
  );
}

export function resolveTelemetryVersion(
  environment: TelemetryEnvironment,
  options?: Pick<TelemetryResourceOptions, 'version' | 'env'>,
): string {
  const sourceEnv = options?.env ?? process.env;
  const candidate =
    parseSafePattern(options?.version, SAFE_VERSION_PATTERN) ??
    parseSafePattern(sourceEnv.RENDER_GIT_COMMIT, SAFE_VERSION_PATTERN) ??
    parseSafePattern(sourceEnv.GIT_SHA, SAFE_VERSION_PATTERN) ??
    parseSafePattern(sourceEnv.APP_VERSION, SAFE_VERSION_PATTERN);
  if (candidate) return candidate;
  if (
    environment === 'production' ||
    sourceEnv.NODE_ENV?.trim() === 'production'
  ) {
    return 'unknown';
  }
  return 'dev';
}

export function resolveTelemetryIdentity(
  options?: TelemetryResourceOptions,
): TelemetryIdentity {
  const sourceEnv = options?.env ?? process.env;
  const serviceName = resolveTelemetryServiceName(options);
  const environment = resolveTelemetryEnvironment(options);
  const version = resolveTelemetryVersion(environment, options);
  const instanceId = parseSafePattern(
    options?.instanceId ?? sourceEnv.RENDER_INSTANCE_ID,
    SAFE_INSTANCE_PATTERN,
  );
  const processId =
    parseSafePattern(options?.processId, SAFE_UUID_PATTERN) ?? randomUUID();
  const serviceInstanceId = instanceId
    ? `${instanceId}.${processId}`
    : processId;

  return {
    serviceName,
    environment,
    version,
    ...(instanceId ? { instanceId } : {}),
    processId,
    serviceInstanceId,
  };
}

export function createTelemetryResource(identity: TelemetryIdentity): Resource {
  return resourceFromAttributes({
    [ATTR_SERVICE_NAME]: identity.serviceName,
    [ATTR_SERVICE_VERSION]: identity.version,
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: identity.environment,
    [ATTR_SERVICE_INSTANCE_ID]: identity.serviceInstanceId,
  });
}
