import { getSafeErrorDiagnostics } from '../lib/logger/diagnostics.js';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../lib/logger/events.js';
import { workerLogger } from '../lib/logger/index.js';

type QuotaEvent = Extract<
  TelemetryEventInput,
  { event: 'quota_outcome_recorded' }
>;

export type QuotaRecordedOutcome = QuotaEvent['outcome'];
export type QuotaRecordedReason = QuotaEvent['reason'];

export function recordQuotaOutcome(params: {
  operation: 'quota.settle' | 'quota.release' | 'quota.sweep';
  outcome: QuotaRecordedOutcome;
  reason?: QuotaRecordedReason;
  durationMs: number;
  affectedRowCount?: number;
  error?: unknown;
  correlation: TrustedContext;
}): void {
  const level: 'info' | 'warn' | 'error' =
    params.outcome === 'failed'
      ? 'error'
      : params.outcome === 'unknown' ||
          params.outcome === 'zero_rows_affected' ||
          params.outcome === 'stale_attempt'
        ? 'warn'
        : 'info';

  workerLogger.event(
    {
      event: 'quota_outcome_recorded',
      timestamp: new Date().toISOString(),
      level,
      operation: params.operation,
      outcome: params.outcome,
      reason: params.reason,
      durationMs: Math.max(0, params.durationMs),
      affectedRowCount: params.affectedRowCount,
      ...(params.error !== undefined &&
        getSafeErrorDiagnostics(params.error, { operation: params.operation })),
    },
    params.correlation,
  );
}
