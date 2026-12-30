import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Job, UnrecoverableError, Worker } from 'bullmq';
import { z } from 'zod';
import { db, sql as sqlClient } from './db/client.js';
import { MEDIA_KINDS } from './db/schema/enums.js';
import { env } from './env.js';
import {
  CircuitOpenError,
  geminiCircuitBreaker,
} from './lib/circuitBreaker.js';
import { AppError } from './lib/errors.js';
import { isPermanentError, publicFailureMessage } from './lib/jobErrors.js';
import { getSafeErrorDiagnostics } from './lib/logger/diagnostics.js';
import { workerLogger } from './lib/logger/index.js';
import {
  createRedisConnection,
  type MediaJobData,
  mediaJobId,
  observeMediaJob,
  QUEUE_NAME,
  type ReceivedMediaJob,
} from './lib/queue.js';
import { reportBillingSignals } from './modules/billing/billingSignals.js';
import { configuredPaddleCheckoutApi } from './modules/billing/checkout.js';
import { configuredPaddleReaders } from './modules/billing/paddleReader.js';
import { PaddleBillingWorker } from './modules/billing/paddleWorker.js';
import {
  deferQueuedUploadExpiry,
  findExpiredQueuedUploads,
  releaseAbandonedUploads,
} from './modules/billing/quota.persistence.js';
import {
  type ProcessingJob,
  ReceiptAttemptFailure,
} from './modules/processing/contracts.js';
import {
  DocumentProcessingService,
  defaultWorkerDeps,
  recordTerminalFailure,
  type WorkerDeps,
} from './modules/processing/processing.service.js';
import { WorkerAttempts } from './telemetry/attempt.js';
import { installProcessShutdown } from './telemetry/process-shutdown.js';

export {
  defaultWorkerDeps,
  findOrCreateInventoryItem,
  loadDocumentInput,
  processReceipt,
  processRecipe,
  recordTerminalFailure,
  type WorkerDeps,
} from './modules/processing/processing.service.js';

const groupId = z.guid();
const jobIdentitySchema = z.object({
  uploadId: groupId,
  shopId: groupId,
  quotaLeaseToken: groupId,
});
const mediaKindSchema = z.enum(MEDIA_KINDS);

export async function runJob(
  data: ReceivedMediaJob,
  job: ProcessingJob,
  deps: WorkerDeps = defaultWorkerDeps,
): Promise<void> {
  await observeMediaJob(data.traceparent, () => processJob(data, job, deps));
}

export function runTrackedJob(
  job: Job<ReceivedMediaJob>,
  attempts: WorkerAttempts,
  deps: WorkerDeps = defaultWorkerDeps,
): Promise<void> {
  return observeMediaJob(job.data.traceparent, () =>
    attempts.run(job, (jobRunId, evidence) =>
      processJob(
        job.data,
        {
          jobRunId,
          attemptsStarted: job.attemptsStarted,
          evidence,
          updateProgress: (value) => job.updateProgress(value),
        },
        deps,
      ),
    ),
  );
}

async function processJob(
  data: ReceivedMediaJob,
  job: ProcessingJob,
  deps: WorkerDeps,
): Promise<'completed' | 'skipped'> {
  if (data.kind === 'order') {
    throw new UnrecoverableError('Order document processing has been retired');
  }
  const kind = mediaKindSchema.safeParse(data.kind);
  if (!kind.success) {
    throw new UnrecoverableError(`Unsupported job kind: ${data.kind}`);
  }
  const identity = jobIdentitySchema.safeParse(data);
  if (!identity.success) {
    throw new UnrecoverableError(
      'Media jobs require a valid upload ID, shop ID, and quota reservation',
    );
  }
  const validJob = { ...data, ...identity.data, kind: kind.data };

  if (!geminiCircuitBreaker.canExecute()) {
    throw new CircuitOpenError(env.CIRCUIT_BREAKER_RESET_MS);
  }

  const deadline = Date.now() + env.RECEIPT_PROCESSING_TIMEOUT_MS;
  const checkDeadline = () => {
    if (Date.now() > deadline) {
      throw new Error(
        `Job exceeded overall processing deadline of ${env.RECEIPT_PROCESSING_TIMEOUT_MS}ms`,
      );
    }
  };

  try {
    checkDeadline();
    const result = await new DocumentProcessingService(deps).run(validJob, job);
    geminiCircuitBreaker.recordSuccess();
    return result;
  } catch (error) {
    const reason = error instanceof ReceiptAttemptFailure ? error.cause : error;
    const permanent =
      isPermanentError(reason) ||
      (reason instanceof AppError && reason.statusCode < 500);
    if (!(reason instanceof CircuitOpenError) && !permanent) {
      geminiCircuitBreaker.recordFailure();
    }

    const deadlineExceeded =
      reason instanceof Error && reason.message.includes('deadline exceeded');
    if (permanent || deadlineExceeded) {
      const failureRecord = await recordTerminalFailure(
        deps,
        validJob,
        error,
        undefined,
        { jobRunId: job.jobRunId },
      );
      if (job.evidence) {
        job.evidence.failurePersisted = failureRecord.failurePersisted;
        job.evidence.quotaOutcome = failureRecord.quotaOutcome;
      }
      throw Object.assign(
        new UnrecoverableError(publicFailureMessage(reason)),
        { cause: error },
      );
    }
    throw error;
  }
}

export async function recordFinalJobFailure(
  deps: WorkerDeps,
  job: Pick<Job<ReceivedMediaJob>, 'data' | 'getState'>,
  error: Error,
) {
  const data = job.data;
  const kind = mediaKindSchema.safeParse(data.kind);
  if (!kind.success) return;
  const identity = jobIdentitySchema.safeParse(data);
  if (!identity.success) return;
  const failure =
    error instanceof UnrecoverableError && error.cause ? error.cause : error;
  if ((await job.getState()) === 'failed') {
    await recordTerminalFailure(
      deps,
      { ...data, ...identity.data, kind: kind.data },
      failure,
    );
  }
}

export async function recoverExpiredQueuedUploads(
  deps: WorkerDeps,
  getState: (jobId: string) => ReturnType<Job<MediaJobData>['getState']>,
  now = new Date(),
) {
  const expired = await findExpiredQueuedUploads(deps.db, now);
  for (const data of expired) {
    const state = await getState(
      mediaJobId(data.uploadId, data.quotaLeaseToken),
    );
    if (state === 'unknown' || state === 'failed' || state === 'completed') {
      await recordTerminalFailure(
        deps,
        { ...data, uploadedBy: null },
        new Error('Processing stopped. Submit the document to try again.'),
        now,
        { recovery: true },
      );
    } else {
      await deferQueuedUploadExpiry(
        deps.db,
        data.shopId,
        data.uploadId,
        data.quotaLeaseToken,
        now,
      );
    }
  }
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

function startWorker(): void {
  const attempts = new WorkerAttempts(env.JOB_LOCK_DURATION_MS);
  const worker = new Worker<ReceivedMediaJob>(
    QUEUE_NAME,
    (job) => runTrackedJob(job, attempts),
    {
      connection: createRedisConnection(),
      concurrency: env.RECEIPT_WORKER_CONCURRENCY,
      lockDuration: env.JOB_LOCK_DURATION_MS,
    },
  );

  const pendingFailureWrites = new Set<Promise<void>>();
  worker.on('completed', (job) => {
    attempts.completed(job);
  });
  worker.on('stalled', (id) => {
    void attempts
      .stalled(id, () => Job.fromId<ReceivedMediaJob>(worker, id))
      .catch((error: unknown) => {
        workerLogger.error(
          getSafeErrorDiagnostics(error, { operation: 'worker.stall_state' }),
          'could not check stalled job state',
        );
      });
  });
  worker.on('failed', (job, error) => {
    if (!job) return;
    attempts.failed(job, error);
    const uploadId = groupId.safeParse(job.data.uploadId).data;
    const failureWrite = recordFinalJobFailure(defaultWorkerDeps, job, error)
      .catch((stateError: unknown) => {
        workerLogger.error(
          {
            uploadId,
            ...getSafeErrorDiagnostics(stateError, {
              operation: 'worker.job_state',
            }),
          },
          'could not check failed job state',
        );
      })
      .finally(() => {
        pendingFailureWrites.delete(failureWrite);
      });
    pendingFailureWrites.add(failureWrite);
  });
  worker.on('error', (error) => {
    workerLogger.error(
      getSafeErrorDiagnostics(error, { operation: 'worker.run' }),
      'worker error',
    );
  });

  let sweep: Promise<void> | undefined;
  const expireHolds = () => {
    sweep ??= releaseAbandonedUploads(db)
      .then(async (released) => {
        if (released.length)
          workerLogger.info(
            { count: released.length },
            'abandoned upload holds released',
          );
        await reportBillingSignals(
          db,
          workerLogger.child({
            entryPoint: 'scheduler',
            requestId: randomUUID(),
          }),
        );
        await recoverExpiredQueuedUploads(defaultWorkerDeps, async (id) => {
          const job = await Job.fromId<ReceivedMediaJob>(worker, id);
          return job ? job.getState() : 'unknown';
        });
      })
      .catch((error: unknown) => {
        workerLogger.error(
          getSafeErrorDiagnostics(error, { operation: 'worker.cleanup' }),
          'upload hold cleanup failed',
        );
      })
      .finally(() => {
        sweep = undefined;
      });
  };
  expireHolds();
  const sweepTimer = setInterval(expireHolds, 60_000);
  sweepTimer.unref();

  const billingWorkers = configuredPaddleReaders().map(
    ({ environment, reader }) =>
      new PaddleBillingWorker(
        db,
        environment,
        reader,
        (context, error) => {
          workerLogger.warn(
            {
              ...context,
              errorType: error instanceof Error ? error.name : typeof error,
            },
            'Paddle billing read will retry',
          );
        },
        undefined,
        configuredPaddleCheckoutApi(environment),
      ),
  );
  let billingRun: Promise<void> | undefined;
  const syncBilling = () => {
    billingRun ??= Promise.allSettled(
      billingWorkers.map(async (billing) => {
        for (
          let count = 0;
          count < 10 && (await billing.processEvent());
          count++
        ) {
          if (stopping) return;
        }
        if (!stopping) await billing.reconcileDue();
      }),
    )
      .then((results) => {
        if (results.some(({ status }) => status === 'rejected'))
          workerLogger.error('Paddle billing sweep failed');
      })
      .finally(() => {
        billingRun = undefined;
      });
  };
  let stopping = false;
  const billingTimer = billingWorkers.length
    ? setInterval(syncBilling, 5000)
    : undefined;
  billingTimer?.unref();
  if (billingTimer) syncBilling();
  installProcessShutdown(workerLogger, [
    () => {
      stopping = true;
      clearInterval(sweepTimer);
      clearInterval(billingTimer);
      return worker.close();
    },
    () => {
      attempts.flush();
      return Promise.resolve();
    },
    () => Promise.allSettled(pendingFailureWrites),
    async () => sweep,
    async () => billingRun,
    () => sqlClient.end({ timeout: 5 }),
  ]);
  workerLogger.event({
    event: 'process_started',
    level: 'info',
    timestamp: new Date().toISOString(),
  });
}

if (isEntrypoint()) {
  startWorker();
}
