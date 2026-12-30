import { type Meter, metrics } from '@opentelemetry/api';
import type {
  HttpCompletionEvent,
  StreamEvent,
} from '../http/request-context.js';
import type { classifyHttpOperation } from './sampling.js';

export const SLOW_PROBE_MS = 1_000;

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
    completion?: Pick<HttpCompletionEvent, 'method' | 'route' | 'syncOutcome'>,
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
      ...(completion && {
        'http.request.method': completion.method,
        'http.route': completion.route,
      }),
      ...(completion?.syncOutcome && {
        'neuton.sync.outcome': completion.syncOutcome,
      }),
    };
    requests.add(1, attributes);
    if (operation !== 'stream') duration.record(durationMs / 1_000, attributes);
  };
}

export function createStreamMetrics(
  meter: Meter = metrics.getMeter('neuton.http'),
) {
  const events = meter.createCounter('neuton.sync.stream.events', {
    unit: '{event}',
  });
  const setup = meter.createHistogram('neuton.sync.stream.setup.duration', {
    unit: 's',
  });
  return (event: StreamEvent) => {
    const attributes = {
      'http.route': event.route,
      'neuton.outcome': event.outcome,
    };
    events.add(1, attributes);
    if (event.stage === 'sync.stream.setup') {
      setup.record(event.durationMs / 1_000, attributes);
    }
  };
}
