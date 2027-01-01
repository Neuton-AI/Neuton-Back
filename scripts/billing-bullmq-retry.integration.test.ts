import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import postgres from 'postgres';
import type { MediaJobData, ReceivedMediaJob } from '../src/lib/queue.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const redisUrl = process.env.NEUTON_TEST_REDIS_URL;

test('BullMQ drains the old worker and retires waiting, delayed and retried orders alongside a recipe', {
  skip:
    skipWithoutDisposableDatabase ||
    (!redisUrl && 'set NEUTON_TEST_REDIS_URL to a disposable Redis instance'),
  timeout: 60_000,
}, async () => {
  assert.match(requireTestValue(redisUrl), /^redis:\/\/127\.0\.0\.1:\d+$/);
  const { db, sql } = await import('../src/db/client.js');
  const { runJob, defaultWorkerDeps, recordFinalJobFailure } = await import(
    '../src/worker.js'
  );
  const { completeDocument, mediaUploadServices, presignDocument } =
    await import('../src/lib/mediaUploads.js');
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const name = `retired-order-${randomUUID()}`;
  const redis = new Redis(requireTestValue(redisUrl), {
    maxRetriesPerRequest: null,
  });
  const queue = new Queue<ReceivedMediaJob>(name, { connection: redis });
  const events = new QueueEvents(name, { connection: redis });
  const shopId = randomUUID();
  const userId = randomUUID();
  const legacy: ReceivedMediaJob = {
    kind: 'order',
    uploadId: randomUUID(),
    shopId,
    uploadedBy: userId,
  };
  let signalOldActive!: () => void;
  let finishOld!: () => void;
  const oldActive = new Promise<void>((resolve) => {
    signalOldActive = resolve;
  });
  const oldJobMayFinish = new Promise<void>((resolve) => {
    finishOld = resolve;
  });
  const oldWorker = new Worker<ReceivedMediaJob>(
    name,
    async (job) => {
      if (job.name === 'already-failed')
        throw new Error('Failure before retirement');
      assert.equal(job.name, 'active-retired-job');
      signalOldActive();
      await oldJobMayFinish;
    },
    { connection: redis },
  );
  let currentWorker: Worker<ReceivedMediaJob> | undefined;
  const deps = {
    ...defaultWorkerDeps,
    db,
    createSourcePreview: undefined,
    getObjectBytes: (path: string) => {
      assert.ok(
        path.startsWith(`${shopId}/recipes/`),
        'only current recipe objects may be read',
      );
      return Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    },
    extractRecipe: () =>
      Promise.resolve({
        name: 'Captured bread',
        description: null,
        prepTimeMinutes: 20,
        yieldQuantity: 1,
        yieldUnit: 'loaf',
        allergens: [],
        steps: [],
        ingredients: [
          {
            extractedName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 1,
            rawSrcUnit: 'kg',
            baseUnit: null,
            baseUnitAmount: null,
          },
        ],
      }),
  };
  try {
    await events.waitUntilReady();
    const retried = await queue.add('already-failed', legacy, { attempts: 1 });
    await assert.rejects(
      retried.waitUntilFinished(events, 10_000),
      /Failure before retirement/,
    );
    const active = await queue.add('active-retired-job', legacy);
    await oldActive;
    assert.equal(await active.getState(), 'active');
    const stopped = oldWorker.close();
    finishOld();
    await stopped;
    assert.equal(await active.getState(), 'completed');

    const waiting = await queue.add('waiting', legacy, { attempts: 3 });
    const delayed = await queue.add('delayed', legacy, {
      attempts: 3,
      delay: 60_000,
    });
    assert.equal(await waiting.getState(), 'waiting');
    assert.equal(await delayed.getState(), 'delayed');
    await retried.retry('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    await delayed.promote();

    await sql`INSERT INTO shops (country_code, id, name, slug) VALUES ('ES', ${shopId}, 'Cutover shop', ${shopId})`;
    await sql`INSERT INTO users (id, email) VALUES (${userId}, ${`${userId}@example.test`})`;
    const actor = { shopId, userId, role: 'owner' as const, currency: 'USD' };
    const uploads = {
      ...mediaUploadServices,
      db,
      createPresignedUploadUrl: (path: string) => Promise.resolve(path),
      getObjectMetadata: () =>
        Promise.resolve({
          contentType: 'image/jpeg',
          byteSize: 4,
        }),
      enqueueMediaJob: async (data: MediaJobData) => {
        const job = await queue.add(data.kind, data);
        enqueuedJobIds.push(String(job.id));
        return { queued: true, jobId: String(job.id) };
      },
    };
    const enqueuedJobIds: string[] = [];
    const { uploadId } = await presignDocument(uploads, {
      ...actor,
      body: {
        kind: 'recipe',
        sources: [{ contentType: 'image/jpeg', byteSize: 4 }],
      },
    });
    const completed = await completeDocument(uploads, {
      ...actor,
      body: { uploadId },
    });
    assert.equal(completed.queued, true);
    assert.equal('jobId' in completed, false);
    const recipeJob = await queue.getJob(requireTestValue(enqueuedJobIds[0]));
    assert.ok(recipeJob);

    currentWorker = new Worker<ReceivedMediaJob>(
      name,
      (job) => runJob(job.data, job, deps),
      { connection: redis },
    );
    await Promise.all([
      ...[waiting, delayed, retried].map(async (job) => {
        await assert.rejects(
          job.waitUntilFinished(events, 10_000),
          /Order document processing has been retired/,
        );
        const failed = await queue.getJob(requireTestValue(job.id));
        assert.ok(failed);
        assert.equal(failed.attemptsMade, 1);
        await recordFinalJobFailure(
          deps,
          failed,
          new Error(failed.failedReason),
        );
      }),
      recipeJob.waitUntilFinished(events, 10_000),
    ]);
    const [recipe] =
      await sql`SELECT name, status FROM recipes WHERE shop_id = ${shopId}`;
    assert.deepEqual(recipe, { name: 'Captured bread', status: 'unverified' });
    assert.deepEqual((await readShopUsage(db, shopId, new Date())).recipes, {
      limit: 5,
      used: 1,
      reserved: 0,
    });
    assert.equal(
      (await sql`SELECT id FROM orders WHERE shop_id = ${shopId}`).length,
      0,
    );
  } finally {
    finishOld();
    await oldWorker.close();
    await currentWorker?.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
    redis.disconnect();
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
  }
});

test('BullMQ keeps a receipt reservation through automatic retry and releases on final failure', {
  skip:
    skipWithoutDisposableDatabase ||
    (!redisUrl && 'set NEUTON_TEST_REDIS_URL to a disposable Redis instance'),
  timeout: 35_000,
}, async () => {
  assert.match(requireTestValue(redisUrl), /^redis:\/\/127\.0\.0\.1:\d+$/);
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  const { enqueueMediaJobOn } = await import('../src/lib/queue.js');
  const { defaultWorkerDeps, runTrackedJob, recordFinalJobFailure } =
    await import('../src/worker.js');
  const { WorkerAttempts } = await import('../src/telemetry/attempt.js');
  const { completeDocument, mediaUploadServices, presignDocument } =
    await import('../src/lib/mediaUploads.js');
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const name = `subscription-retry-${randomUUID()}`;
  const redis = new Redis(requireTestValue(redisUrl), {
    maxRetriesPerRequest: null,
  });
  const queue = new Queue<MediaJobData>(name, {
    connection: redis,
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: 'fixed', delay: 2000 },
    },
  });
  let allowFinalFailure!: () => void;
  const firstFailureObserved = new Promise<void>((resolve) => {
    allowFinalFailure = resolve;
  });
  let attempts = 0;
  const summaries: Array<{
    outcome: string;
    jobRunId?: string;
    uploadId?: string;
  }> = [];
  const tracker = new WorkerAttempts(10_000, (event, context) => {
    if (event.event !== 'worker_attempt_completed') return;
    summaries.push({
      outcome: event.outcome,
      jobRunId: context?.jobRunId,
      uploadId: context?.uploadId,
    });
  });
  const deps = {
    ...defaultWorkerDeps,
    db,
    createSourcePreview: undefined,
    getObjectBytes: () =>
      Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    extractReceipt: async () => {
      if (++attempts === 2) await firstFailureObserved;
      throw new Error('Transient extraction failure');
    },
  };
  const worker = new Worker<MediaJobData>(
    name,
    (job) => runTrackedJob(job, tracker, deps),
    { connection: redis },
  );
  try {
    const shopId = randomUUID(),
      userId = randomUUID();
    await sql`insert into shops (country_code, id, name, slug, timezone) values ('ES', ${shopId}, 'Retry shop', ${shopId}, 'UTC')`;
    await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
    const actor = { shopId, userId, role: 'owner' as const, currency: 'USD' };
    const uploads = {
      ...mediaUploadServices,
      db,
      createPresignedUploadUrl: (path: string) => Promise.resolve(path),
      getObjectMetadata: () =>
        Promise.resolve({
          contentType: 'image/jpeg',
          byteSize: 4,
        }),
      enqueueMediaJob: (data: MediaJobData) => enqueueMediaJobOn(queue, data),
    };
    const { uploadId } = await presignDocument(uploads, {
      ...actor,
      body: {
        kind: 'receipt',
        sources: [{ contentType: 'image/jpeg', byteSize: 4 }],
      },
    });
    const observed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Retry and final failure not observed'));
      }, 20_000);
      worker.on('failed', (job, error) => {
        if (!job) return;
        tracker.failed(job, error);
        void (async () => {
          await recordFinalJobFailure(deps, job, error);
          const receipt = (await readShopUsage(db, shopId, new Date()))
            .receipts;
          assert.equal(receipt.reserved, job.attemptsMade === 1 ? 1 : 0);
          assert.equal(receipt.used, 0);
          if (job.attemptsMade === 1) allowFinalFailure();
          if (job.attemptsMade === 2) {
            clearTimeout(timer);
            resolve();
          }
        })().catch((failure: unknown) => {
          clearTimeout(timer);
          reject(
            failure instanceof Error ? failure : new Error(String(failure)),
          );
        });
      });
      worker.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const [, completion] = await Promise.all([
      observed,
      completeDocument(uploads, { ...actor, body: { uploadId } }),
    ]);
    assert.equal(completion.queued, true);
    assert.equal('jobId' in completion, false);
    assert.deepEqual(
      summaries.map((summary) => summary.outcome),
      ['retry_scheduled', 'terminal_failure'],
    );
    assert.ok(
      summaries.every(
        (summary) => summary.jobRunId && summary.uploadId === uploadId,
      ),
    );
    assert.equal(new Set(summaries.map((summary) => summary.jobRunId)).size, 2);
    const [row] =
      await sql`select r.status, u.queued_at from receipts r join media_uploads u on u.receipt_id = r.id
      where r.id = ${uploadId}`;
    assert.deepEqual({ ...row }, { status: 'failed', queued_at: null });
  } finally {
    allowFinalFailure();
    await worker.close();
    tracker.flush();
    await queue.obliterate({ force: true });
    await queue.close();
    redis.disconnect();
    await Promise.all([sql.end(), appSql.end()]);
  }
});
