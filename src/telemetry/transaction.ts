import { AsyncLocalStorage } from 'node:async_hooks';
import { context, SpanStatusCode, TraceFlags, trace } from '@opentelemetry/api';
import { isTransientDatabaseError } from '../lib/dbErrors.js';
import type { TrustedContext } from '../lib/logger/events.js';
import { workerLogger } from '../lib/logger/index.js';

type Step =
  | 'transaction.begin'
  | 'transaction.commit'
  | 'receipt.save'
  | 'recipe.save'
  | 'quota.settle'
  | 'upload.complete'
  | 'failure.record'
  | 'quota.release'
  | 'upload.clear_queue';
type TransactionOperation =
  'receipt.commit' | 'recipe.commit' | 'receipt.failure' | 'recipe.failure';
export type TransactionOutcome = 'committed' | 'rolled_back' | 'unknown';

export interface TransactionSettlement {
  outcome: TransactionOutcome;
  failedStep?: Step;
  sqlState?: string;
}

interface Settlement {
  outcome: TransactionOutcome;
  sqlState?: string;
}

const settlementScope = new AsyncLocalStorage<Settlement>();

export function captureTransactionCommand(command: string | undefined) {
  const settlement = settlementScope.getStore();
  if (!settlement) {
    return undefined;
  }
  return (tag?: string, sqlState?: string) => {
    if (
      (command === 'COMMIT' || command === 'ROLLBACK') &&
      tag === 'ROLLBACK'
    ) {
      settlement.outcome = 'rolled_back';
    }
    if (command === 'COMMIT' && tag === 'COMMIT') {
      settlement.outcome = 'committed';
    }
    if (sqlState) settlement.sqlState = sqlState;
  };
}

export async function observeDocumentCommit(
  operation: TransactionOperation,
  correlation: TrustedContext,
  attempt: number | undefined,
  run: (step: (next: Step) => void) => Promise<void>,
): Promise<TransactionSettlement> {
  const started = performance.now();
  const settlement: Settlement = { outcome: 'unknown' };
  const progress: { step: Step } = { step: 'transaction.begin' };
  let failed = false;
  let retryable: boolean | undefined;
  const parent = context.active();
  const current = trace.getSpanContext(parent);
  const span =
    current && (current.traceFlags & TraceFlags.SAMPLED) !== 0
      ? trace.getTracer('neuton.database').startSpan(operation, {}, parent)
      : undefined;
  const scoped = span ? trace.setSpan(parent, span) : parent;

  try {
    await context.with(scoped, () =>
      settlementScope.run(settlement, () =>
        run((next) => {
          progress.step = next;
          settlement.sqlState = undefined;
        }),
      ),
    );
    return {
      outcome: settlement.outcome,
      failedStep:
        settlement.outcome === 'rolled_back' ? progress.step : undefined,
      sqlState: settlement.sqlState,
    };
  } catch (error) {
    failed = true;
    if (settlement.outcome === 'rolled_back') {
      retryable = isTransientDatabaseError(error);
    }
    throw error;
  } finally {
    const { outcome, sqlState } = settlement;
    const failedStep =
      failed || outcome === 'rolled_back' ? progress.step : undefined;
    const durationMs = performance.now() - started;
    try {
      if (failed || progress.step !== 'transaction.begin') {
        context.with(scoped, () => {
          workerLogger.event(
            {
              event: 'db_transaction_settled',
              level: outcome === 'committed' ? 'info' : 'warn',
              timestamp: new Date().toISOString(),
              operation,
              outcome,
              durationMs,
              attempt,
              failedStep,
              retryable,
              sqlState,
            },
            correlation,
          );
        });
      }
      span?.setAttributes({
        'neuton.transaction.outcome': outcome,
        'neuton.transaction.failed_step': failedStep,
        'neuton.transaction.attempt': attempt,
        'neuton.transaction.retryable': retryable,
        'db.response.status_code': sqlState,
      });
      span?.setStatus({
        code:
          outcome === 'committed' ? SpanStatusCode.OK : SpanStatusCode.ERROR,
      });
    } catch {
      void 0;
    } finally {
      try {
        span?.end();
      } catch {
        void 0;
      }
    }
  }
}
