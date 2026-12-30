import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import type { MediaJobData } from '../src/lib/queue.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('expired presigns compete for capacity again, and retired jobs cannot touch a new attempt', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const { db } = await import('../src/db/client.js');
  try {
    const { releaseAbandonedUploads } = await import(
      '../src/modules/billing/quota.persistence.js'
    );
    const { readShopUsage } = await import(
      '../src/modules/billing/usage.persistence.js'
    );
    const { presignDocument, completeDocument, mediaUploadServices } =
      await import('../src/lib/mediaUploads.js');
    const {
      recordTerminalFailure,
      recoverExpiredQueuedUploads,
      runJob,
      defaultWorkerDeps,
    } = await import('../src/worker.js');
    const { mediaJobId } = await import('../src/lib/queue.js');
    const shopId = randomUUID();
    const userId = randomUUID();
    await sql`insert into shops (country_code, id, name, slug, timezone) values ('ES', ${shopId}, 'Recovery', ${shopId}, 'UTC')`;
    await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
    await sql`insert into recipes (shop_id, name, status)
      select ${shopId}, 'Existing recipe ' || i, 'verified' from generate_series(1, 4) i`;
    const submitted: MediaJobData[] = [];
    let dispatchAvailable = true;
    const deps = {
      ...mediaUploadServices,
      db,
      createPresignedUploadUrl: (path: string) => Promise.resolve(path),
      getObjectMetadata: () =>
        Promise.resolve({
          contentType: 'image/jpeg',
          byteSize: 2,
        }),
      enqueueMediaJob: (data: MediaJobData) => {
        submitted.push(data);
        if (!dispatchAvailable) throw new Error('Queue unavailable');
        return Promise.resolve({
          queued: true,
          jobId: mediaJobId(data.uploadId, data.quotaLeaseToken),
        });
      },
    };
    const presign = (body: unknown) =>
      presignDocument(deps, {
        body,
        shopId,
        userId,
        currency: 'USD',
        role: 'owner',
      });
    const complete = (uploadId: string) =>
      completeDocument(deps, { body: { uploadId }, shopId, role: 'owner' });
    const usage = async () =>
      (await readShopUsage(db, shopId, new Date())).recipes.reserved;
    const expire = (
      uploadId: string,
    ) => sql`update document_usage set lease_until = now() - interval '1 minute'
      where shop_id = ${shopId} and document_id = ${uploadId}`;
    const recipe = {
      kind: 'recipe',
      sources: [{ contentType: 'image/jpeg', byteSize: 2 }],
    };
    const initial = await presign(recipe);
    await expire(initial.uploadId);
    await releaseAbandonedUploads(db);
    assert.equal(await usage(), 0);
    const rival = await presign(recipe);
    await assert.rejects(presign({ uploadId: initial.uploadId }), {
      code: 'QUOTA_EXCEEDED',
    });
    await expire(rival.uploadId);
    await releaseAbandonedUploads(db);
    await presign({ uploadId: initial.uploadId });
    await presign({ uploadId: initial.uploadId });
    dispatchAvailable = false;
    await assert.rejects(complete(initial.uploadId), /Queue unavailable/);
    dispatchAvailable = true;
    const firstJob = requireTestValue(submitted[0]);
    assert.ok(firstJob.quotaLeaseToken);
    const firstComplete = await complete(initial.uploadId);
    const secondComplete = await complete(initial.uploadId);
    assert.equal(firstComplete.queued, true);
    assert.equal(secondComplete.queued, true);
    assert.equal('jobId' in firstComplete, false);
    assert.equal('jobId' in secondComplete, false);
    assert.ok(
      submitted.every(
        (job) =>
          mediaJobId(job.uploadId, job.quotaLeaseToken) ===
          mediaJobId(initial.uploadId, firstJob.quotaLeaseToken),
      ),
    );

    await expire(initial.uploadId);
    await releaseAbandonedUploads(db);
    assert.equal(await usage(), 1, 'queued work retains its slot');
    const workerDeps = {
      ...defaultWorkerDeps,
      db,
      createSourcePreview: undefined,
      getObjectBytes: () =>
        Promise.reject(new Error('retired worker touched storage')),
    };
    await recordTerminalFailure(
      workerDeps,
      firstJob,
      new Error('All attempts exhausted'),
    );
    assert.equal(await usage(), 0);
    await complete(initial.uploadId);
    const secondJob = requireTestValue(submitted.at(-1));
    assert.notEqual(secondJob.quotaLeaseToken, firstJob.quotaLeaseToken);
    const updateProgress = () =>
      assert.fail('Stale and invalid attempts must not report progress');
    await runJob(firstJob, { updateProgress }, workerDeps);
    await recordTerminalFailure(
      workerDeps,
      firstJob,
      new Error('delayed duplicate failure callback'),
    );
    assert.equal(await usage(), 1);
    const [row] =
      await sql`select queued_at, processed_at from media_uploads where id = ${initial.uploadId}`;
    assert.ok(row?.queued_at);
    assert.equal(row.processed_at, null);
    const recipeState = () =>
      sql`select status, error_message from recipes where id = ${initial.recipeId}`;
    const beforeInvalid = await recipeState();
    const wrongKind = { ...secondJob, kind: 'receipt' as const };
    await runJob(wrongKind, { updateProgress }, workerDeps);
    await recordTerminalFailure(
      workerDeps,
      wrongKind,
      new Error('Invalid attempt failed'),
    );
    assert.deepEqual(await recipeState(), beforeInvalid);
    assert.equal(await usage(), 1);

    // Even if maintenance wins against a completion, the completion must acquire
    // a current hold in the same transaction that marks the upload queued.
    await recordTerminalFailure(
      workerDeps,
      secondJob,
      new Error('Final error'),
    );
    await presign({ uploadId: initial.uploadId });
    await expire(initial.uploadId);
    await Promise.all([
      releaseAbandonedUploads(db),
      complete(initial.uploadId),
    ]);
    assert.equal(await usage(), 1);
    await expire(initial.uploadId);
    await recoverExpiredQueuedUploads(workerDeps, () =>
      Promise.resolve('active'),
    );
    assert.equal(await usage(), 1);
    await expire(initial.uploadId);
    await recoverExpiredQueuedUploads(workerDeps, () =>
      Promise.resolve('unknown'),
    );
    assert.equal(await usage(), 0);
  } finally {
    await sql.end();
  }
});

test('quota restoration proves rows affected, distinguishes stale/already-released/failed releases, and makes later recovery searchable', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  const { workerLogger } = await import('../src/lib/logger/index.js');
  const { releaseUploadHold } = await import(
    '../src/modules/billing/quota.persistence.js'
  );
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const {
    recordTerminalFailure,
    recoverExpiredQueuedUploads,
    defaultWorkerDeps,
  } = await import('../src/worker.js');
  const { mediaUploads } = await import('../src/db/schema/index.js');
  const { eq } = await import('drizzle-orm');

  const captured: Array<{
    event: Record<string, unknown>;
    context: Record<string, unknown> | undefined;
  }> = [];
  t.mock.method(
    workerLogger,
    'event',
    (event: Record<string, unknown>, context?: Record<string, unknown>) => {
      captured.push({ event, context });
    },
  );

  const shopId = randomUUID();
  const userId = randomUUID();
  const receiptId = randomUUID();
  const uploadId = randomUUID();
  const leaseToken = randomUUID();
  try {
    await sql`insert into shops (country_code, id, name, slug, timezone) values ('ES', ${shopId}, 'Quota Proof', ${shopId}, 'UTC')`;
    await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
    await sql`insert into receipts (id, shop_id, status) values (${receiptId}, ${shopId}, 'processing')`;
    const sources = [
      {
        sourceId: randomUUID(),
        storagePath: `${shopId}/receipts/page.jpg`,
        contentType: 'image/jpeg',
        byteSize: 2,
        originalFilename: 'page.jpg',
      },
    ];
    await sql`insert into media_uploads (id, shop_id, kind, receipt_id, sources, queued_at)
      values (${uploadId}, ${shopId}, 'receipt', ${receiptId}, ${sql.json(sources)}, now())`;
    await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
      values (${shopId}, date_trunc('month', now()), date_trunc('month', now()) + interval '1 month', 'UTC')`;
    await sql`insert into document_usage (shop_id, kind, document_id, period_start, lease_until, lease_token)
      values (${shopId}, 'receipt', ${uploadId}, date_trunc('month', now()), now() + interval '1 hour', ${leaseToken})`;

    const [uploadRow] = await db
      .select()
      .from(mediaUploads)
      .where(eq(mediaUploads.id, uploadId));
    assert.ok(uploadRow);

    // 1. Stale lease token does not release active hold
    const staleResult = await db.transaction((tx) =>
      releaseUploadHold(tx, uploadRow, randomUUID()),
    );
    assert.deepEqual(staleResult, {
      outcome: 'stale_attempt',
      affectedRowCount: 0,
    });

    // 2. Failed terminal failure write leaves hold unresolved and records one independent quota failure
    const failingDeps = {
      ...defaultWorkerDeps,
      db: new Proxy(db, {
        get(target, prop): unknown {
          if (prop === 'transaction') {
            return () =>
              Promise.reject(new Error('synthetic release db error'));
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    };
    const jobData: MediaJobData = {
      shopId,
      uploadId,
      kind: 'receipt',
      uploadedBy: userId,
      quotaLeaseToken: leaseToken,
    };
    const failedOutcome = await recordTerminalFailure(
      failingDeps,
      jobData,
      new Error('terminal extraction failure'),
    );
    assert.equal(failedOutcome.failurePersisted, false);
    assert.equal(failedOutcome.quotaOutcome, 'unknown');
    const failedQuotaEvents = captured.filter(
      ({ event }) => event.event === 'quota_outcome_recorded',
    );
    assert.equal(failedQuotaEvents.length, 1);
    const [firstFailed] = failedQuotaEvents;
    assert.ok(firstFailed);
    assert.equal(firstFailed.event.outcome, 'failed');
    assert.equal(firstFailed.event.reason, 'compensation_failed');
    assert.equal(firstFailed.context?.uploadId, uploadId);
    assert.equal(
      (await readShopUsage(db, shopId, new Date())).receipts.reserved,
      1,
      'hold remains actionable after failed release',
    );

    // 3. Subsequent expired-upload recovery releases the hold and is separately searchable
    captured.length = 0;
    await sql`update document_usage set lease_until = now() - interval '1 minute'
      where shop_id = ${shopId} and document_id = ${uploadId}`;
    await recoverExpiredQueuedUploads({ ...defaultWorkerDeps, db }, () =>
      Promise.resolve('failed'),
    );
    assert.equal(
      (await readShopUsage(db, shopId, new Date())).receipts.reserved,
      0,
    );
    const recoveredEvent = captured.find(
      ({ event }) => event.event === 'quota_outcome_recorded',
    );
    assert.ok(recoveredEvent);
    assert.equal(recoveredEvent.event.operation, 'quota.sweep');
    assert.equal(recoveredEvent.event.outcome, 'recovered');
    assert.equal(recoveredEvent.event.affectedRowCount, 1);
    assert.equal(recoveredEvent.context?.uploadId, uploadId);

    // 4. Re-running conditional release on already-released hold proves already_released via read-back
    const alreadyReleased = await db.transaction((tx) =>
      releaseUploadHold(tx, uploadRow, leaseToken),
    );
    assert.deepEqual(alreadyReleased, {
      outcome: 'already_released',
      affectedRowCount: 0,
    });
  } finally {
    await sql`delete from shops where id = ${shopId}`;
    await Promise.all([sql.end(), appSql.end()]);
  }
});
