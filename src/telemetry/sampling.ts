import { randomInt } from 'node:crypto';
import {
  type Attributes,
  type Context,
  TraceFlags,
  trace,
} from '@opentelemetry/api';
import {
  type Sampler,
  SamplingDecision,
  type SamplingResult,
} from '@opentelemetry/sdk-trace';

export const SAMPLING_CLASS = 'neuton.operation.class';

const defaults = {
  critical: 100,
  authentication: 25,
  crud: 20,
  sync: 5,
  stream: 5,
  probe: 0,
  unknown: 5,
};

type OperationClass = keyof typeof defaults;

const routeClasses: readonly [RegExp, OperationClass][] = [
  [/^\/health\/?$/i, 'probe'],
  [/^\/api\/v1\/(?:sync\/events|shop-invitations\/events)\/?$/i, 'stream'],
  [/^\/api\/v1\/sync(?:\/|$)/i, 'sync'],
  [
    /^\/api\/v1\/(?:auth(?:\/|$)|session\/?$|profile\/password\/?$)/i,
    'authentication',
  ],
  [/^\/api\/v1\/(?:uploads|receipts|billing)(?:\/|$)/i, 'critical'],
  [
    /^\/api\/v1\/(?:analytics|categories|inventory|orders|profile|recipes|shop|shops|shop-invitations)(?:\/|$)/i,
    'crud',
  ],
];

export function classifyHttpOperation(url: string | undefined): OperationClass {
  const path = url?.split('?', 1)[0] ?? '';
  return routeClasses.find(([pattern]) => pattern.test(path))?.[1] ?? 'unknown';
}

export function incomingSamplingAttributes(request: {
  url?: string;
}): Attributes {
  return { [SAMPLING_CLASS]: classifyHttpOperation(request.url) };
}

function resolvePercent(value: string | undefined, fallback: number): number {
  const text = value?.trim();
  if (!text || !/^(?:[0-9]|[1-9][0-9]|100)$/.test(text)) return fallback;
  return Number(text);
}

export function createTelemetrySampler(
  env: NodeJS.ProcessEnv,
  drawPercent: () => number = () => randomInt(10_000) / 100,
): Sampler {
  const rates = new Map<string, number>([
    [
      'critical',
      resolvePercent(env.TELEMETRY_TRACE_CRITICAL_PERCENT, defaults.critical),
    ],
    [
      'authentication',
      resolvePercent(env.TELEMETRY_TRACE_AUTH_PERCENT, defaults.authentication),
    ],
    ['crud', resolvePercent(env.TELEMETRY_TRACE_CRUD_PERCENT, defaults.crud)],
    ['sync', resolvePercent(env.TELEMETRY_TRACE_SYNC_PERCENT, defaults.sync)],
    [
      'stream',
      resolvePercent(env.TELEMETRY_TRACE_SYNC_PERCENT, defaults.stream),
    ],
    [
      'probe',
      resolvePercent(env.TELEMETRY_TRACE_PROBE_PERCENT, defaults.probe),
    ],
    [
      'unknown',
      resolvePercent(env.TELEMETRY_TRACE_UNKNOWN_PERCENT, defaults.unknown),
    ],
  ]);
  return {
    shouldSample(
      parentContext: Context,
      _traceId,
      _name,
      _kind,
      attributes,
    ): SamplingResult {
      const parent = trace.getSpanContext(parentContext);
      if (parent && trace.isSpanContextValid(parent) && !parent.isRemote) {
        return {
          decision:
            (parent.traceFlags & TraceFlags.SAMPLED) !== 0
              ? SamplingDecision.RECORD_AND_SAMPLED
              : SamplingDecision.NOT_RECORD,
          ...(parent.traceState && { traceState: parent.traceState }),
        };
      }

      const operation = attributes[SAMPLING_CLASS];
      const rate =
        rates.get(typeof operation === 'string' ? operation : 'unknown') ??
        rates.get('unknown') ??
        defaults.unknown;
      return {
        decision:
          rate === 100 || (rate > 0 && drawPercent() < rate)
            ? SamplingDecision.RECORD_AND_SAMPLED
            : SamplingDecision.NOT_RECORD,
      };
    },
    toString: () => 'NeutonTelemetrySampler',
  };
}
