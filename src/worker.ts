import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Job, Worker, UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { db, sql as sqlClient } from './db/client.js';
import {
  createRedisConnection,
  mediaJobId,
  QUEUE_NAME,
  type MediaJobData,
  type ReceivedMediaJob,
} from './lib/queue.js';
import { MEDIA_KINDS } from './db/schema/enums.js';
import { env } from './env.js';
import { workerLogger, loggerFactory } from './lib/logger/index.js';
import {
  geminiCircuitBreaker,
  CircuitOpenError,
} from './lib/circuitBreaker.js';
import { isPermanentError, publicFailureMessage } from './lib/jobErrors.js';
import { getSafeErrorDiagnostics } from './lib/dbErrors.js';
import { AppError } from './lib/errors.js';
import { reportBillingSignals } from './modules/billing/billingSignals.js';
import { deferQueuedUploadExpiry, findExpiredQueuedUploads, releaseAbandonedUploads } from './modules/billing/quota.persistence.js';
import { configuredPaddleReaders } from './modules/billing/paddleReader.js';
import { PaddleBillingWorker } from './modules/billing/paddleWorker.js';
import { configuredPaddleCheckoutApi } from './modules/billing/checkout.js';
import {
  DocumentProcessingService,
  defaultWorkerDeps,
  type WorkerDeps,
  recordTerminalFailure,
} from './modules/processing/processing.service.js';
import { ReceiptAttemptFailure, type ProcessingJob } from './modules/processing/contracts.js';
export {
  processReceipt,
  processRecipe,
  loadDocumentInput,
  findOrCreateInventoryItem,
  recordTerminalFailure,
  defaultWorkerDeps,
  type WorkerDeps,
} from './modules/processing/processing.service.js';
function jobLogContext(data: ReceivedMediaJob, job: ProcessingJob) {
  return {
    entryPoint: 'worker',
    requestId: job.id,
    jobId: job.id,
    kind: data.kind,
    shopId: data.shopId,
    userId: data.uploadedBy ?? undefined,
    traceId: data.traceId,
  };
}

const groupId = z.string().uuid();

function hasCurrentKind(data: ReceivedMediaJob): data is ReceivedMediaJob & Pick<MediaJobData, 'kind'> {
  return MEDIA_KINDS.some((kind) => kind === data.kind);
}

function hasJobIdentity(data: ReceivedMediaJob): data is ReceivedMediaJob & Pick<MediaJobData, 'uploadId' | 'quotaLeaseToken'> {
  return groupId.safeParse(data.uploadId).success && groupId.safeParse(data.shopId).success &&
    groupId.safeParse(data.quotaLeaseToken).success;
}

export async function runJob(
  data: ReceivedMediaJob,
  job: ProcessingJob,
  deps: WorkerDeps = defaultWorkerDeps,
): Promise<void> {
  if (data.kind === 'order') {
    throw new UnrecoverableError('Order document processing has been retired');
  }
  const jobLogger = workerLogger.child(jobLogContext(data, job));
  if (!hasCurrentKind(data)) {
    throw new UnrecoverableError(`Unsupported job kind: ${String(data.kind)}`);
  }
  if (!hasJobIdentity(data)) {
    throw new UnrecoverableError('Media jobs require a valid upload ID, shop ID, and quota reservation');
  }
  jobLogger.info('job started');

  if (!geminiCircuitBreaker.canExecute()) {
    const status = geminiCircuitBreaker.getStatus();
    jobLogger.warn(
      { circuitState: status.state, failureCount: status.failureCount },
      'circuit breaker open, failing fast',
    );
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
    await new DocumentProcessingService(deps).run(data, job);
    geminiCircuitBreaker.recordSuccess();
  } catch (error) {
    const reason = error instanceof ReceiptAttemptFailure ? error.cause : error;
    const permanent = isPermanentError(reason) || (reason instanceof AppError && reason.statusCode < 500);
    if (!(reason instanceof CircuitOpenError) && !permanent) {
      geminiCircuitBreaker.recordFailure();
    }

    const deadlineExceeded = reason instanceof Error && reason.message.includes('deadline exceeded');
    if (permanent || deadlineExceeded) {
      await recordTerminalFailure(deps, data, error);
      throw Object.assign(new UnrecoverableError(publicFailureMessage(reason)), { cause: error });
    }
    throw error;
  }

  jobLogger.info('job completed');
}

export async function recordFinalJobFailure(deps: WorkerDeps, job: Pick<Job<ReceivedMediaJob>, 'data' | 'getState'>, error: Error) {
  const data = job.data;
  if (!hasCurrentKind(data) || !hasJobIdentity(data)) return;
  const failure = error instanceof UnrecoverableError && error.cause ? error.cause : error;
  if (await job.getState() === 'failed') await recordTerminalFailure(deps, data, failure);
}

export async function recoverExpiredQueuedUploads(
  deps: WorkerDeps, getState: (jobId: string) => ReturnType<Job<MediaJobData>['getState']>, now = new Date(),
) {
  const expired = await findExpiredQueuedUploads(deps.db, now);
  for (const data of expired) {
    const state = await getState(mediaJobId(data.uploadId, data.quotaLeaseToken));
    if (state === 'unknown' || state === 'failed' || state === 'completed') {
      await recordTerminalFailure(deps, { ...data, uploadedBy: null }, new Error('Processing stopped. Submit the document to try again.'), now);
    } else {
      await deferQueuedUploadExpiry(deps.db, data.shopId, data.uploadId, data.quotaLeaseToken, now);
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
  const worker = new Worker<ReceivedMediaJob>(
    QUEUE_NAME,
    (job) => runJob(job.data, job),
    {
      connection: createRedisConnection(),
      concurrency: env.RECEIPT_WORKER_CONCURRENCY,
      lockDuration: env.JOB_LOCK_DURATION_MS,
    },
  );

  worker.on('completed', (job) =>
    workerLogger.info(
      { jobId: job.id, traceId: job.data.traceId, shopId: job.data.shopId },
      'job done',
    ),
  );
  worker.on('failed', (job, error) => {
    workerLogger.error(
      {
        jobId: job?.id,
        ...getSafeErrorDiagnostics(error),
        traceId: job?.data.traceId,
        shopId: job?.data.shopId,
      },
      'job failed',
    );
    if (!job) return;
    void recordFinalJobFailure(defaultWorkerDeps, job, error).catch((stateError: unknown) => {
      workerLogger.error({
        jobId: job.id,
        ...getSafeErrorDiagnostics(stateError),
      }, 'could not check failed job state');
    });
  });
  worker.on('error', (error) =>
    workerLogger.error(getSafeErrorDiagnostics(error), 'worker error'),
  );

  workerLogger.info(
    { queue: QUEUE_NAME, concurrency: env.RECEIPT_WORKER_CONCURRENCY },
    'neuton vision worker ready',
  );

  let sweep: Promise<void> | undefined;
  const expireHolds = () => {
    sweep ??= releaseAbandonedUploads(db).then(async (released) => {
      if (released.length) workerLogger.info({ count: released.length }, 'abandoned upload holds released');
      await reportBillingSignals(db, workerLogger.child({ entryPoint: 'scheduler', requestId: randomUUID() }));
      await recoverExpiredQueuedUploads(defaultWorkerDeps, async (id) => {
        const job = await Job.fromId<ReceivedMediaJob>(worker, id);
        return job ? job.getState() : 'unknown';
      });
    }).catch((error: unknown) => {
      workerLogger.error(getSafeErrorDiagnostics(error), 'upload hold cleanup failed');
    }).finally(() => { sweep = undefined; });
  };
  expireHolds();
  const sweepTimer = setInterval(expireHolds, 60_000);
  sweepTimer.unref();

  const billingWorkers = configuredPaddleReaders().map(({ environment, reader }) =>
    new PaddleBillingWorker(db, environment, reader, (context, error) => {
      workerLogger.warn({ ...context, errorType: error instanceof Error ? error.name : typeof error }, 'Paddle billing read will retry');
    }, undefined, configuredPaddleCheckoutApi(environment)));
  let billingRun: Promise<void> | undefined;
  const syncBilling = () => {
    billingRun ??= Promise.allSettled(billingWorkers.map(async (billing) => {
      for (let count = 0; count < 10 && await billing.processEvent(); count++) {
        if (stopping) return;
      }
      if (!stopping) await billing.reconcileDue();
    })).then((results) => {
      if (results.some(({ status }) => status === 'rejected')) workerLogger.error('Paddle billing sweep failed');
    }).finally(() => { billingRun = undefined; });
  };
  let stopping = false;
  const billingTimer = billingWorkers.length ? setInterval(syncBilling, 5000) : undefined;
  billingTimer?.unref();
  if (billingTimer) syncBilling();
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    clearInterval(sweepTimer);
    clearInterval(billingTimer);
    workerLogger.info(`${signal} received, closing worker`);
    const timer = setTimeout(() => process.exit(1), 15000);
    timer.unref();
    try {
      await worker.close();
      await sweep;
      await billingRun;
      await sqlClient.end({ timeout: 5 });
      await loggerFactory.shutdown();
      clearTimeout(timer);
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (isEntrypoint()) {
  startWorker();
}
