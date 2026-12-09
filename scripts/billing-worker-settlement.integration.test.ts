import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import type { Job } from 'bullmq';
import type { MediaJobData } from '../src/lib/queue.js';

test('a redelivered receipt settles once across a month boundary and downgrade', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(testDatabaseUrl!, { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  try {
    const { runJob, processRecipe, defaultWorkerDeps } = await import('../src/worker.js');
    const { readShopUsage, receiptPeriod } = await import('../src/modules/billing/usage.persistence.js');
    const { completeDocument, presignDocument, mediaUploadServices } = await import('../src/lib/mediaUploads.js');
    const { mediaJobId } = await import('../src/lib/queue.js');
    const { verifyReceipt } = await import('../src/lib/verifyReceipt.js');
    const shopId = randomUUID();
    const userId = randomUUID();
    const uploadId = randomUUID();
    const quotaLeaseToken = randomUUID();
    const storagePath = `${shopId}/receipts/front.jpg`;
    const sources = ['front', 'back'].map((page) => ({
      sourceId: randomUUID(), storagePath: `${shopId}/receipts/${page}.jpg`,
      contentType: 'image/jpeg', byteSize: 2, originalFilename: `${page}.jpg`,
    }));
    await sql`insert into shops (country_code, id, name, slug, timezone) values ('ES', ${shopId}, 'Settlement', ${shopId}, 'UTC')`;
    await sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`;
    await sql`insert into shop_billing (shop_id, plan, access_until)
      values (${shopId}, 'solo', now() + interval '1 day')`;
    await sql`insert into receipts (id, shop_id, storage_path) values (${uploadId}, ${shopId}, ${storagePath})`;
    await sql`insert into media_uploads (id, shop_id, kind, receipt_id, sources, queued_at)
      values (${uploadId}, ${shopId}, 'receipt', ${uploadId}, ${sql.json(sources)}, now())`;
    await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
      values (${shopId}, '2020-01-01', '2020-02-01', 'UTC')`;
    await sql`insert into document_usage (shop_id, kind, document_id, period_start, lease_until, lease_token)
      values (${shopId}, 'receipt', ${uploadId}, '2020-01-01', now() + interval '1 hour', ${quotaLeaseToken})`;
    const data: MediaJobData = {
      uploadId, quotaLeaseToken, shopId, storagePath, kind: 'receipt', uploadedBy: null,
      contentType: 'image/jpeg', originalFilename: 'front.jpg',
    };
    let extractions = 0;
    const deps = {
      ...defaultWorkerDeps, db, createSourcePreview: undefined,
      getObjectBytes: async () => new Uint8Array([1, 2]),
      extractReceipt: async (document: Parameters<typeof defaultWorkerDeps.extractReceipt>[0]) => {
        assert.equal(document.sources?.length, 2);
        extractions++;
        return {
          merchantName: 'Cafe', receiptDate: null, totalAmount: 4, taxAmount: null, currency: 'USD',
          items: [{
            rawName: 'Flour', rawMaterialName: 'Flour', rawSku: null, isSkuEnriched: false, quantity: 1,
            rawSrcUnit: 'kg', srcUnit: 'kg', srcUnitAmount: null, baseUnit: null, baseUnitAmount: null,
            unitPrice: 4, totalPrice: 4, confidence: 1,
          }],
        };
      },
    };
    const run = (crash = false) => runJob(data, {
      id: `worker-${uploadId}`,
      updateProgress: async (progress: number) => {
        if (crash && progress === 100) throw new Error('Simulated worker interruption');
      },
    } as unknown as Job<MediaJobData>, deps);
    const readState = async () => (await sql`select r.status, u.processed_at is not null as processed,
      d.committed_at is not null as committed, d.lease_until is not null as held
      from receipts r join media_uploads u on u.receipt_id = r.id
      join document_usage d on d.document_id = u.id and d.shop_id = u.shop_id
      where r.id = ${uploadId}`)[0];

    await assert.rejects(run(true), /Simulated worker interruption/);
    assert.deepEqual({ ...await readState() }, { status: 'pending', processed: false, committed: false, held: true });
    const currentPeriod = await receiptPeriod(db, shopId, new Date());
    await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
      values (${shopId}, ${currentPeriod.startsAt}, ${currentPeriod.endsAt}, ${currentPeriod.timezone})`;
    await sql`insert into document_usage (shop_id, kind, document_id, period_start, committed_at)
      select ${shopId}, 'receipt', gen_random_uuid(), ${currentPeriod.startsAt}, now() from generate_series(1, 10)`;
    await sql`update shop_billing set access_until = now() - interval '1 second' where shop_id = ${shopId}`;
    const capped = await readShopUsage(db, shopId, new Date());
    assert.equal(capped.plan, 'free');
    assert.equal(capped.receipts.used, capped.receipts.limit);
    await Promise.all([run(), run()]);
    assert.equal(extractions, 2);
    assert.deepEqual({ ...await readState() }, { status: 'unverified', processed: true, committed: true, held: false });
    assert.deepEqual((await readShopUsage(db, shopId, new Date())).receipts, capped.receipts);
    const reservedMonth = new Date('2020-01-31T12:00:00Z');
    assert.equal((await readShopUsage(db, shopId, reservedMonth)).receipts.used, 1);
    const completed = await completeDocument({
      ...mediaUploadServices, db,
      enqueueMediaJob: async () => assert.fail('Processed receipt was dispatched again'),
    }, { body: { uploadId }, shopId, role: 'owner' });
    assert.equal(completed.jobId, mediaJobId(uploadId, quotaLeaseToken));
    const [line] = await sql<{ id: string }[]>`select id from receipt_items where receipt_id = ${uploadId}`;
    assert.ok(line);
    const verified = await verifyReceipt({ db, shopId, userId, receiptId: uploadId, items: [{ id: line.id, accepted: false }] });
    assert.equal(verified.status, 'verified');
    assert.equal((await readShopUsage(db, shopId, reservedMonth)).receipts.used, 1);
    assert.deepEqual((await readShopUsage(db, shopId, new Date())).receipts, capped.receipts);
    await sql`delete from receipts where id = ${uploadId}`;
    assert.equal((await readShopUsage(db, shopId, reservedMonth)).receipts.used, 1);

    await sql`insert into recipes (shop_id, name, status)
      select ${shopId}, 'Existing recipe ' || i, 'verified' from generate_series(1, 4) i`;
    const recipeDeps = {
      ...deps,
      searchProductForCountry: () => async () => [],
      extractRecipe: async () => ({
        name: 'Extracted recipe', description: null, prepTimeMinutes: null, yieldQuantity: 1,
        yieldUnit: 'portion', allergens: [], steps: [],
        ingredients: [{ rawName: 'Flour', rawMaterialName: 'Flour', quantity: 1, rawSrcUnit: 'g', baseUnit: 'g', baseUnitAmount: 1 }],
      }),
    };
    const legacyData: MediaJobData = { ...data, kind: 'recipe', uploadId: undefined };
    const recipeJob = { id: 'legacy-recipe' } as Job<MediaJobData>;
    await processRecipe(recipeDeps, { ...legacyData, storagePath: `${shopId}/recipes/legacy.jpg` }, recipeJob);
    await assert.rejects(processRecipe(recipeDeps, { ...legacyData, storagePath: `${shopId}/recipes/extra.jpg` }, recipeJob), {
      code: 'QUOTA_EXCEEDED',
    });
    assert.deepEqual((await readShopUsage(db, shopId, new Date())).recipes, { used: 5, reserved: 0, limit: 5 });

    await sql`update recipes set is_active = false where shop_id = ${shopId} and name = 'Existing recipe 1'`;
    const recipeUpload = await presignDocument({ ...mediaUploadServices, db, createPresignedUploadUrl: async (path) => path }, {
      body: { kind: 'recipe', sources: [{ contentType: 'image/jpeg', byteSize: 2 }] },
      shopId, userId, currency: 'USD', role: 'owner',
    });
    await sql`update media_uploads set queued_at = now() where id = ${recipeUpload.uploadId}`;
    const [recipeHold] = await sql`select lease_token from document_usage where document_id = ${recipeUpload.uploadId}`;
    await runJob({ ...data, uploadId: recipeUpload.uploadId, quotaLeaseToken: recipeHold!.lease_token, kind: 'recipe' }, recipeJob, recipeDeps);
    assert.deepEqual((await readShopUsage(db, shopId, new Date())).recipes, { used: 5, reserved: 0, limit: 5 });
  } finally {
    await Promise.all([sql.end(), appSql.end()]);
  }
});
