import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { MediaJobData } from '../src/lib/queue.js';

const redisUrl = process.env.NEUTON_TEST_REDIS_URL;
process.env.BILLING_QUOTAS_ENABLED = 'true';

test('BullMQ keeps a receipt reservation through automatic retry and releases on final failure', {
  skip: skipWithoutDisposableDatabase || (!redisUrl && 'set NEUTON_TEST_REDIS_URL to a disposable Redis instance'),
  timeout: 35_000,
}, async () => {
  assert.match(redisUrl!, /^redis:\/\/127\.0\.0\.1:\d+$/);
  const sql = postgres(testDatabaseUrl!, { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  const { enqueueMediaJobOn } = await import('../src/lib/queue.js');
  const { defaultWorkerDeps, runJob, recordFinalJobFailure } = await import('../src/worker.js');
  const { completeDocument, mediaUploadServices, presignDocument } = await import('../src/lib/mediaUploads.js');
  const { readShopUsage } = await import('../src/modules/billing/usage.persistence.js');
  const name = `subscription-retry-${randomUUID()}`;
  const redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
  const queue = new Queue<MediaJobData>(name, { connection: redis, defaultJobOptions: {
    attempts: 2, backoff: { type: 'fixed', delay: 2000 },
  } });
  let allowFinalFailure!: () => void;
  const firstFailureObserved = new Promise<void>((resolve) => { allowFinalFailure = resolve; });
  let attempts = 0;
  const deps = {
    ...defaultWorkerDeps, db, createSourcePreview: undefined,
    getObjectBytes: async () => new Uint8Array([1, 2]),
    extractReceipt: async () => {
      if (++attempts === 2) await firstFailureObserved;
      throw new Error('Transient extraction failure');
    },
  };
  const worker = new Worker<MediaJobData>(name, (job) => runJob(job.data, job, deps), { connection: redis });
  try {
    const shopId = randomUUID(), userId = randomUUID();
    await sql`insert into shops (id, name, slug, timezone) values (${shopId}, 'Retry shop', ${shopId}, 'UTC')`;
    await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
    const actor = { shopId, userId, role: 'owner' as const, currency: 'USD' };
    const uploads = {
      ...mediaUploadServices, db,
      createPresignedUploadUrl: async (path: string) => path,
      getObjectMetadata: async () => ({ contentType: 'image/jpeg', byteSize: 2 }),
      enqueueMediaJob: (data: MediaJobData) => enqueueMediaJobOn(queue, data),
    };
    const { uploadId } = await presignDocument(uploads, {
      ...actor, body: { kind: 'receipt', sources: [{ contentType: 'image/jpeg', byteSize: 2 }] },
    });
    const observed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Retry and final failure not observed')), 20_000);
      worker.on('failed', (job, error) => {
        if (!job) return;
        void (async () => {
          await recordFinalJobFailure(deps, job, error);
          const receipt = (await readShopUsage(db, shopId, new Date())).receipts;
          assert.equal(receipt.reserved, job.attemptsMade === 1 ? 1 : 0);
          assert.equal(receipt.used, 0);
          if (job.attemptsMade === 1) allowFinalFailure();
          if (job.attemptsMade === 2) {
            clearTimeout(timer);
            resolve();
          }
        })().catch((failure: unknown) => { clearTimeout(timer); reject(failure); });
      });
      worker.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
    const [, completion] = await Promise.all([observed, completeDocument(uploads, { ...actor, body: { uploadId } })]);
    assert.match(completion.jobId!, new RegExp(`^upload-${uploadId}-[0-9a-f-]{36}$`));
    const [row] = await sql`select r.status, u.queued_at from receipts r join media_uploads u on u.receipt_id = r.id
      where r.id = ${uploadId}`;
    assert.deepEqual({ ...row }, { status: 'failed', queued_at: null });
  } finally {
    allowFinalFailure();
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    redis.disconnect();
    await Promise.all([sql.end(), appSql.end()]);
  }
});
