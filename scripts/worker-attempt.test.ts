import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { UnrecoverableError } from 'bullmq';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../src/lib/logger/events.js';
import { WorkerAttempts } from '../src/telemetry/attempt.js';

function fixtures() {
  const events: Array<{
    payload: TelemetryEventInput;
    context: TrustedContext | undefined;
  }> = [];
  const tracker = new WorkerAttempts(30_000, (payload, context) => {
    events.push({ payload, context });
  });
  const uploadId = randomUUID();
  const quotaLeaseToken = randomUUID();
  const job: Parameters<WorkerAttempts['failed']>[0] = {
    id: `${uploadId}--${quotaLeaseToken}`,
    data: {
      uploadId,
      quotaLeaseToken,
      shopId: randomUUID(),
      uploadedBy: null,
      kind: 'receipt',
    },
    attemptsStarted: 1,
    attemptsMade: 0,
    stalledCounter: 0,
    opts: { attempts: 2 },
    timestamp: 1,
    processedOn: 50,
  };
  return { events, tracker, job, quotaLeaseToken };
}

test('worker attempts distinguish the recorded terminal and retry transitions', async () => {
  const { events, tracker, job, quotaLeaseToken } = fixtures();
  const error = new Error(`private payload ${quotaLeaseToken}`);
  await assert.rejects(
    tracker.run(job, () => Promise.reject(error)),
    error,
  );
  job.attemptsMade++;
  tracker.failed(job, error);

  const retry = { ...job, attemptsStarted: 2 };
  await tracker.run(retry, () => Promise.resolve('completed'));
  tracker.completed(retry);

  const rejected = { ...job, attemptsMade: 0 };
  const invalid = new UnrecoverableError('Job validation rejected the input');
  await assert.rejects(
    tracker.run(rejected, () => Promise.reject(invalid)),
    invalid,
  );
  rejected.attemptsMade++;
  rejected.finishedOn = 100;
  tracker.failed(rejected, invalid);
  tracker.failed(rejected, invalid);

  const attempts = events.flatMap(({ payload }) =>
    payload.event === 'worker_attempt_completed' ? [payload] : [],
  );
  assert.deepEqual(
    attempts.map(({ outcome, attempt, queueWaitMs }) => [
      outcome,
      attempt,
      queueWaitMs,
    ]),
    [
      ['retry_scheduled', 1, 49],
      ['recovered', 2, undefined],
      ['terminal_failure', 1, 49],
    ],
  );
  assert.equal(new Set(events.map(({ context }) => context?.jobRunId)).size, 3);
  assert.equal(attempts.at(-1)?.reason, 'invalid_input');
  assert.ok(!JSON.stringify(events).includes(quotaLeaseToken));
});

test('late callbacks cannot assign an old failure or stall to a new pickup', async () => {
  const { events, tracker, job } = fixtures();
  await tracker.run(job, () => Promise.resolve('completed'));
  type StallSnapshot = {
    attemptsStarted: number;
    stalledCounter: number;
  };
  let resolveSnapshot!: (snapshot: StallSnapshot) => void;
  const snapshot = new Promise<StallSnapshot>((resolve) => {
    resolveSnapshot = resolve;
  });
  const checkStall = tracker.stalled(job.id ?? '', () => snapshot);

  const next = { ...job, attemptsStarted: 2, stalledCounter: 1 };
  await tracker.run(next, () => Promise.resolve('skipped'));
  job.attemptsMade++;
  job.finishedOn = 200;
  tracker.failed(job, new Error('late callback'));
  resolveSnapshot({ attemptsStarted: 1, stalledCounter: 1 });
  await checkStall;
  tracker.completed(next);
  assert.deepEqual(
    events.flatMap(({ payload }) =>
      payload.event === 'worker_attempt_completed' ? [payload.outcome] : [],
    ),
    ['unknown', 'skipped'],
  );
});

test('a stall requires a Redis snapshot for the observed pickup', async () => {
  const { events, tracker, job } = fixtures();
  await tracker.run(job, () => Promise.resolve('completed'));
  await tracker.stalled(job.id ?? '', () =>
    Promise.resolve({ attemptsStarted: 2, stalledCounter: 1 }),
  );
  assert.equal(events.length, 0);
  await tracker.stalled(job.id ?? '', () =>
    Promise.resolve({ attemptsStarted: 1, stalledCounter: 1 }),
  );
  tracker.flush();
  assert.deepEqual(
    events.flatMap(({ payload }) =>
      payload.event === 'worker_attempt_completed' ? [payload.outcome] : [],
    ),
    ['stalled'],
  );
});
