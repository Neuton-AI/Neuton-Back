import { type Meter, metrics } from '@opentelemetry/api';

export const SLOW_PROBE_MS = 1_000;

import type { classifyHttpOperation } from './sampling.js';

function outcomeForStatus(status: number | undefined) {
  if (status === undefined) return 'aborted';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  if (status >= 300) return 'redirect';
  return 'success';
}

export function createHttpMetrics(
  meter: Meter = metrics.getMeter('neuton.http'),
) {
  const requests = meter.createCounter('neuton.http.requests', {
    unit: '{request}',
  });
  const duration = meter.createHistogram('neuton.http.request.duration', {
    unit: 's',
  });

  return (
    operation: ReturnType<typeof classifyHttpOperation>,
    status: number | undefined,
    durationMs: number,
  ) => {
    const outcome = outcomeForStatus(status);
    if (
      operation === 'probe' &&
      outcome === 'success' &&
      durationMs < SLOW_PROBE_MS
    )
      return;
    const attributes = {
      'neuton.operation.class': operation,
      'neuton.outcome': outcome,
    };
    requests.add(1, attributes);
    if (operation !== 'stream') duration.record(durationMs / 1_000, attributes);
  };
}
