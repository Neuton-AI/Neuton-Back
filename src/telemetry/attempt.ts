import { randomUUID } from 'node:crypto';
import { type Context, context } from '@opentelemetry/api';
import { type Job, UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { MEDIA_KINDS } from '../db/schema/enums.js';
import { CircuitOpenError } from '../lib/circuitBreaker.js';
import { getSafeErrorDiagnostics } from '../lib/logger/diagnostics.js';
import type { TelemetryEventInput } from '../lib/logger/events.js';
import { workerLogger } from '../lib/logger/index.js';
import { QUEUE_NAME, type ReceivedMediaJob } from '../lib/queue.js';
import type { ProcessingAttemptEvidence } from '../modules/processing/contracts.js';

type AttemptJob = Pick<
  Job<ReceivedMediaJob>,
  | 'id'
  | 'data'
  | 'attemptsStarted'
  | 'attemptsMade'
  | 'stalledCounter'
  | 'opts'
  | 'timestamp'
  | 'processedOn'
  | 'finishedOn'
>;
type AttemptEvent = Extract<
  TelemetryEventInput,
  { event: 'worker_attempt_completed' }
>;
type AttemptOutcome = AttemptEvent['outcome'];
type ProcessingResult = 'completed' | 'skipped';

const groupId = z.guid();
const kind = z.enum(MEDIA_KINDS);
const attemptNumber = z.int().positive();
const operation = 'media.process';

interface ObservedAttempt {
  job: AttemptJob;
  jobRunId: string;
  scope: Context;
  startedAt: number;
  finishedAt?: number;
  attempt: number;
  attemptsMade: number;
  stalledCounter: number;
  finishedOn?: number;
  result?: ProcessingResult;
  evidence: ProcessingAttemptEvidence;
  timeout?: NodeJS.Timeout;
}

function failedTransition(
  attempt: ObservedAttempt,
  job: AttemptJob,
): AttemptOutcome {
  if (job.attemptsMade !== attempt.attemptsMade + 1) return 'unknown';
  if (job.finishedOn === undefined) return 'retry_scheduled';
  return job.finishedOn !== attempt.finishedOn ? 'terminal_failure' : 'unknown';
}

function outcomeReason(
  outcome: AttemptOutcome,
  error: unknown,
): AttemptEvent['reason'] {
  if (outcome === 'skipped') return 'no_work';
  if (outcome === 'unknown' || outcome === 'stalled') return 'unknown';
  if (error instanceof CircuitOpenError) return 'circuit_open';
  if (error instanceof UnrecoverableError && error.cause === undefined)
    return 'invalid_input';
  if (error !== undefined) return 'unexpected_error';
  return 'none';
}

export class WorkerAttempts {
  readonly #pending = new Map<string, ObservedAttempt>();
  readonly #transitionTimeoutMs: number;
  readonly #emit: typeof workerLogger.event;

  constructor(
    transitionTimeoutMs: number,
    emit: typeof workerLogger.event = workerLogger.event.bind(workerLogger),
  ) {
    this.#transitionTimeoutMs = transitionTimeoutMs;
    this.#emit = emit;
  }

  async run(
    job: AttemptJob,
    execute: (
      jobRunId: string,
      evidence: ProcessingAttemptEvidence,
    ) => Promise<ProcessingResult>,
  ): Promise<void> {
    const id = job.id;
    const jobRunId = randomUUID();
    const evidence: ProcessingAttemptEvidence = {};
    if (!id) {
      await execute(jobRunId, evidence);
      return;
    }
    const prior = this.#pending.get(id);
    if (prior) this.#finish(id, prior, 'unknown');
    const attempt: ObservedAttempt = {
      job,
      jobRunId,
      scope: context.active(),
      startedAt: performance.now(),
      attempt: attemptNumber.safeParse(job.attemptsStarted).data ?? 1,
      attemptsMade: job.attemptsMade,
      stalledCounter: job.stalledCounter,
      finishedOn: job.finishedOn,
      evidence,
    };
    this.#pending.set(id, attempt);
    try {
      attempt.result = await execute(jobRunId, evidence);
    } finally {
      attempt.finishedAt = performance.now();
      if (this.#pending.get(id) === attempt) {
        attempt.timeout = setTimeout(() => {
          this.#finish(id, attempt, 'unknown');
        }, this.#transitionTimeoutMs).unref();
      }
    }
  }

  completed(job: AttemptJob): void {
    const id = job.id;
    if (!id) return;
    const attempt = this.#pending.get(id);
    if (attempt?.job !== job) return;
    const recovered = attempt.attemptsMade > 0 || attempt.stalledCounter > 0;
    const outcome =
      attempt.result === 'completed' && recovered
        ? 'recovered'
        : attempt.result;
    this.#finish(id, attempt, outcome ?? 'unknown');
  }

  failed(job: AttemptJob, error: unknown): void {
    const id = job.id;
    if (!id) return;
    const attempt = this.#pending.get(id);
    if (attempt?.job !== job) return;
    this.#finish(id, attempt, failedTransition(attempt, job), error);
  }

  async stalled(
    id: string,
    read: () => Promise<
      Pick<AttemptJob, 'attemptsStarted' | 'stalledCounter'> | undefined
    >,
  ): Promise<void> {
    const attempt = this.#pending.get(id);
    if (!attempt) return;
    const snapshot = await read();
    if (
      snapshot?.attemptsStarted === attempt.attempt &&
      snapshot.stalledCounter > attempt.stalledCounter
    )
      this.#finish(id, attempt, 'stalled');
  }

  flush(): void {
    for (const [id, attempt] of this.#pending) {
      this.#finish(id, attempt, 'unknown');
    }
  }

  #finish(
    id: string,
    attempt: ObservedAttempt,
    outcome: AttemptOutcome,
    error?: unknown,
  ): void {
    if (this.#pending.get(id) !== attempt) return;
    this.#pending.delete(id);
    clearTimeout(attempt.timeout);
    const { job } = attempt;
    const uploadId = groupId.safeParse(job.data.uploadId).data;
    const shopId = uploadId
      ? groupId.safeParse(job.data.shopId).data
      : undefined;
    const queueWaitMs =
      attempt.attempt === 1 && job.processedOn !== undefined
        ? Math.max(0, job.processedOn - job.timestamp)
        : undefined;
    const level =
      outcome === 'terminal_failure'
        ? 'error'
        : outcome === 'retry_scheduled' ||
            outcome === 'unknown' ||
            outcome === 'stalled'
          ? 'warn'
          : 'info';
    context.with(attempt.scope, () => {
      this.#emit(
        {
          event: 'worker_attempt_completed',
          timestamp: new Date().toISOString(),
          level,
          operation,
          queue: QUEUE_NAME,
          kind: kind.safeParse(job.data.kind).data,
          outcome,
          reason: outcomeReason(outcome, error),
          durationMs:
            (attempt.finishedAt ?? performance.now()) - attempt.startedAt,
          queueWaitMs,
          attempt: attempt.attempt,
          maxAttempts: attemptNumber.safeParse(job.opts.attempts).data,
          stage: attempt.evidence.failedStage,
          lastCompletedStage: attempt.evidence.lastCompletedStage,
          failurePersisted: attempt.evidence.failurePersisted,
          quotaOutcome: attempt.evidence.quotaOutcome,
          ...(error !== undefined &&
            getSafeErrorDiagnostics(error, { operation })),
        },
        {
          jobRunId: attempt.jobRunId,
          uploadId,
          shopId,
          receiptId: attempt.evidence.receiptId,
          recipeId: attempt.evidence.recipeId,
        },
      );
    });
  }
}
