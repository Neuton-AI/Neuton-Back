import { randomUUID } from 'node:crypto';
import { getSafeErrorDiagnostics } from '../lib/logger/diagnostics.js';
import { workerLogger } from '../lib/logger/index.js';

export interface RecoverySweepCounts {
  recoveredCount: number;
  deferredCount: number;
  failedCount: number;
}

export interface BillingReconcileCounts {
  processedCount: number;
  failedCount: number;
}

export interface BillingSweepWorker {
  processEvent: () => Promise<boolean>;
  reconcileDue: () => Promise<BillingReconcileCounts>;
}

export interface WorkerSweepDeps {
  releaseAbandoned: () => Promise<readonly unknown[]>;
  reportSignals: (runId: string) => Promise<unknown>;
  recoverExpired: () => Promise<RecoverySweepCounts>;
}

export interface ScheduledSweepResult {
  runId: string;
  processedCount: number;
  failedCount: number;
  outcome: 'success' | 'degraded' | 'failure';
  stage?: string;
  emitted: boolean;
}

function resolveSweepOutcome(
  processedCount: number,
  failedCount: number,
): 'success' | 'degraded' | 'failure' {
  if (failedCount === 0) return 'success';
  return processedCount > 0 ? 'degraded' : 'failure';
}

export async function runWorkerSweep(
  deps: WorkerSweepDeps,
): Promise<ScheduledSweepResult> {
  const runId = randomUUID();
  const startedAt = performance.now();
  let processedCount = 0;
  let failedCount = 0;
  let failedStage: string | undefined;
  let firstError: unknown;

  try {
    const released = await deps.releaseAbandoned();
    processedCount += released.length;
  } catch (error) {
    failedCount += 1;
    failedStage = 'quota.sweep';
    firstError = error;
  }

  try {
    await deps.reportSignals(runId);
  } catch (error) {
    failedCount += 1;
    if (!failedStage) {
      failedStage = 'billing.reconcile';
      firstError = error;
    }
  }

  try {
    const recovered = await deps.recoverExpired();
    processedCount += recovered.recoveredCount + recovered.deferredCount;
    if (recovered.failedCount > 0) {
      failedCount += recovered.failedCount;
      if (!failedStage) failedStage = 'worker.cleanup';
    }
  } catch (error) {
    failedCount += 1;
    if (!failedStage) {
      failedStage = 'worker.cleanup';
      firstError = error;
    }
  }

  const outcome = resolveSweepOutcome(processedCount, failedCount);
  if (processedCount === 0 && failedCount === 0) {
    return { runId, processedCount, failedCount, outcome, emitted: false };
  }

  const level: 'info' | 'warn' | 'error' =
    outcome === 'failure' ? 'error' : outcome === 'degraded' ? 'warn' : 'info';
  workerLogger.child({ entryPoint: 'scheduler' }).event(
    {
      event: 'scheduled_run_completed',
      timestamp: new Date().toISOString(),
      level,
      operation: 'worker.cleanup',
      stage: failedStage,
      outcome,
      reason: failedCount > 0 ? 'unexpected_error' : 'none',
      durationMs: Math.max(0, performance.now() - startedAt),
      processedCount,
      failedCount,
      ...(firstError !== undefined &&
        getSafeErrorDiagnostics(firstError, { operation: 'worker.cleanup' })),
    },
    { runId },
  );

  return {
    runId,
    processedCount,
    failedCount,
    outcome,
    stage: failedStage,
    emitted: true,
  };
}

async function drainBillingWorker(
  billing: BillingSweepWorker,
  isStopping: () => boolean,
): Promise<{
  processedCount: number;
  failedCount: number;
  failedStage?: string;
  firstError?: unknown;
}> {
  let processedCount = 0;
  let failedCount = 0;
  let failedStage: string | undefined;
  let firstError: unknown;

  try {
    for (
      let count = 0;
      count < 10 && !isStopping() && (await billing.processEvent());
      count++
    ) {
      processedCount += 1;
    }
  } catch (error) {
    failedCount += 1;
    failedStage = 'billing.webhook';
    firstError = error;
  }

  if (isStopping()) {
    return { processedCount, failedCount, failedStage, firstError };
  }

  try {
    const reconciled = await billing.reconcileDue();
    processedCount += reconciled.processedCount;
    if (reconciled.failedCount > 0) {
      failedCount += reconciled.failedCount;
      failedStage ??= 'billing.reconcile';
    }
  } catch (error) {
    failedCount += 1;
    if (!failedStage) {
      failedStage = 'billing.reconcile';
      firstError = error;
    }
  }

  return { processedCount, failedCount, failedStage, firstError };
}

export async function runBillingSweep(
  workers: readonly BillingSweepWorker[],
  isStopping: () => boolean = () => false,
): Promise<ScheduledSweepResult | undefined> {
  if (workers.length === 0) return undefined;

  const runId = randomUUID();
  const startedAt = performance.now();
  let processedCount = 0;
  let failedCount = 0;
  let failedStage: string | undefined;
  let firstError: unknown;

  for (const billing of workers) {
    if (isStopping()) break;
    const result = await drainBillingWorker(billing, isStopping);
    processedCount += result.processedCount;
    failedCount += result.failedCount;
    if (!failedStage && result.failedStage) {
      failedStage = result.failedStage;
      firstError = result.firstError;
    }
  }

  const outcome = resolveSweepOutcome(processedCount, failedCount);
  if (processedCount === 0 && failedCount === 0) {
    return { runId, processedCount, failedCount, outcome, emitted: false };
  }

  const level: 'info' | 'warn' | 'error' =
    outcome === 'failure' ? 'error' : outcome === 'degraded' ? 'warn' : 'info';
  workerLogger.child({ entryPoint: 'scheduler' }).event(
    {
      event: 'scheduled_run_completed',
      timestamp: new Date().toISOString(),
      level,
      operation: 'billing.reconcile',
      stage: failedStage,
      outcome,
      reason: failedCount > 0 ? 'unexpected_error' : 'none',
      durationMs: Math.max(0, performance.now() - startedAt),
      processedCount,
      failedCount,
      ...(firstError !== undefined &&
        getSafeErrorDiagnostics(firstError, {
          operation: 'billing.reconcile',
        })),
    },
    { runId },
  );

  return {
    runId,
    processedCount,
    failedCount,
    outcome,
    stage: failedStage,
    emitted: true,
  };
}
