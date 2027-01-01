import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Job, type MinimalQueue, QueueKeys } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { z } from 'zod';
import { db } from '../src/db/client.js';
import { MEDIA_KINDS } from '../src/db/schema/enums.js';
import {
  mediaUploads,
  receipts,
  recipes,
  shops,
  users,
} from '../src/db/schema/index.js';
import { getDatabaseErrorCode } from '../src/lib/dbErrors.js';
import { documentParts, MULTI_SOURCE_INSTRUCTION } from '../src/lib/gemini.js';
import {
  completeDocument,
  groupedPresignSchema,
  MAX_SOURCE_BYTES,
  type MediaUploadDeps,
  presignDocument,
  validateSourceLimits,
} from '../src/lib/mediaUploads.js';
import type { MediaJobData } from '../src/lib/queue.js';
import { enqueueMediaJobOn, mediaJobId, QUEUE_NAME } from '../src/lib/queue.js';
import { loadDocumentInput, runJob, type WorkerDeps } from '../src/worker.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { availableRecipeQuota, FakeDb } from './support/fakeDb.js';
import { buildNestCatalogApp } from './support/nestCatalogApp.js';
import {
  buildNestPhase2App,
  SHOP_ID,
  USER_ID,
} from './support/nestPhase2App.js';
import { requireTestValue } from './support/requireTestValue.js';
import { testDatabase } from './support/testDatabase.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const SHOP = '11111111-1111-1111-1111-111111111111';
const UPLOAD = '22222222-2222-2222-2222-222222222222';
const USER = '33333333-3333-3333-3333-333333333333';
const LEASE = '55555555-5555-4555-8555-555555555555';
const receiptJob = {
  uploadId: UPLOAD,
  quotaLeaseToken: LEASE,
  shopId: SHOP,
  uploadedBy: USER,
  kind: 'receipt',
} satisfies MediaJobData;
const JPEG_SAMPLE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);
const PDF_SAMPLE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const sources = [0, 1, 2, 3].map((index) => ({
  sourceId: `${index + 4}4444444-4444-4444-4444-444444444444`,
  storagePath: `${SHOP}/receipts/${index}.jpg`,
  contentType: index === 2 ? 'application/pdf' : 'image/jpeg',
  originalFilename: `${index}.jpg`,
  byteSize: 5,
}));
function upload(overrides = {}) {
  return {
    id: UPLOAD,
    shopId: SHOP,
    uploadedBy: USER,
    kind: 'receipt' as const,
    sources,
    receiptId: 'receipt-id',
    recipeId: null,
    queuedAt: null,
    processedAt: null,
    ...overrides,
  };
}
function harness(row = upload()) {
  const db = new FakeDb({
    ...availableRecipeQuota,
    'select:mediaUploads': [[row]],
    'select:documentUsage': [
      [{ leaseToken: LEASE, leaseUntil: new Date(Date.now() + 60_000) }],
    ],
  });
  const enqueued: MediaJobData[] = [];
  const deps: MediaUploadDeps = {
    db: testDatabase(db),
    createPresignedUploadUrl: (path) =>
      Promise.resolve(`https://upload.test/${path}`),
    getObjectMetadata: (path) =>
      Promise.resolve({
        byteSize: 5,
        contentType: requireTestValue(
          sources.find((source) => source.storagePath === path),
        ).contentType,
      }),
    enqueueMediaJob: (data) => {
      enqueued.push(data);
      return Promise.resolve({
        queued: true,
        jobId: mediaJobId(UPLOAD, data.quotaLeaseToken),
      });
    },
  };
  return { db, deps, enqueued };
}

const presignResponseSchema = z.object({
  uploadId: z.string(),
  receiptId: z.string().nullable(),
  recipeId: z.string().nullable(),
  sources: z
    .tuple([z.object({ sourceId: z.string(), storagePath: z.string() })])
    .rest(z.unknown()),
});

const dispatchedJobSchema = z.object({
  uploadId: z.string(),
  quotaLeaseToken: z.string(),
  shopId: z.string(),
  uploadedBy: z.string().nullable(),
  kind: z.enum(MEDIA_KINDS),
  traceparent: z.string().optional(),
}) satisfies z.ZodType<MediaJobData>;

function inactiveWorker(db: WorkerDeps['db']): WorkerDeps {
  const forbidden = () =>
    assert.fail('Inactive job must not process a document');
  return {
    db,
    getObjectBytes: forbidden,
    extractReceipt: forbidden,
    extractRecipe: forbidden,
    searchProductForCountry: forbidden,
  };
}

function stableQueueJob(
  state: 'active' | 'failed',
  retry: () => Promise<void>,
) {
  const keys = new QueueKeys();
  const noRedis = () => assert.fail('Queue fixture must not connect to Redis');
  const queue: MinimalQueue = Object.assign(new EventEmitter(), {
    name: QUEUE_NAME,
    qualifiedName: keys.getQueueQualifiedName(QUEUE_NAME),
    toKey: (type: string) => keys.toKey(QUEUE_NAME, type),
    opts: { connection: { host: '127.0.0.1', port: 1 } },
    keys: keys.getKeys(QUEUE_NAME),
    closing: undefined,
    databaseType: 'redis' as const,
    redisVersion: '7.0.0',
    waitUntilReady: noRedis,
    trace: noRedis,
    // BullMQ captures the client promise during construction. The tested methods are stubbed.
    client: new Promise<never>(() => undefined),
  });
  const job = new Job<MediaJobData>(
    queue,
    receiptJob.kind,
    receiptJob,
    {},
    mediaJobId(UPLOAD, LEASE),
  );
  job.getState = () => Promise.resolve(state);
  job.retry = retry;
  return job;
}

test('Member receipt and Admin recipe capture preserve the associated shop and review state', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const otherShopId = randomUUID();
  const otherUploaderId = randomUUID();
  await db.insert(shops).values([
    {
      countryCode: 'ES',
      id: SHOP_ID,
      name: 'Capture permissions',
      slug: SHOP_ID,
    },
    {
      countryCode: 'ES',
      id: otherShopId,
      name: 'Other capture shop',
      slug: otherShopId,
    },
  ]);
  await db.insert(users).values([
    { id: USER_ID, email: `${USER_ID}@example.test` },
    { id: otherUploaderId, email: `${otherUploaderId}@example.test` },
  ]);
  const apps = await Promise.all([
    buildNestPhase2App(db, 'member'),
    buildNestPhase2App(db, 'admin'),
    buildNestPhase2App(db, 'owner'),
  ]);
  const catalogApps = await Promise.all([
    buildNestCatalogApp(db, 'member'),
    buildNestCatalogApp(db, 'admin'),
    buildNestCatalogApp(db, 'owner'),
  ]);
  const [member, admin] = apps;
  const headers = {
    cookie: '__Host-neuton-session=test',
    'x-shop-id': SHOP_ID,
  };
  const post = (app: typeof member, path: string, body: object) =>
    request(app.app.getHttpServer())
      .post(`/api/v1/uploads/${path}`)
      .set(headers)
      .send(body);
  const source = {
    contentType: 'image/jpeg',
    byteSize: 8,
    originalFilename: 'capture.jpg',
  };
  try {
    await post(member, 'presign', {
      kind: 'invalid',
      sources: [source],
    }).expect(400);
    await post(member, 'presign', { kind: 'recipe', sources: [source] }).expect(
      403,
    );
    assert.equal(
      (
        await db
          .select()
          .from(mediaUploads)
          .where(eq(mediaUploads.shopId, SHOP_ID))
      ).length,
      0,
    );
    const receipt = presignResponseSchema.parse(
      (
        await post(member, 'presign', {
          kind: 'receipt',
          sources: [source, { ...source, originalFilename: 'second-page.jpg' }],
        }).expect(201)
      ).body,
    );
    const recipe = presignResponseSchema.parse(
      (
        await post(admin, 'presign', {
          kind: 'recipe',
          sources: [source],
        }).expect(201)
      ).body,
    );
    const receiptId = requireTestValue(receipt.receiptId);
    const recipeId = requireTestValue(recipe.recipeId);
    await post(member, 'complete', { uploadId: recipe.uploadId }).expect(403);
    await post(member, 'complete', { uploadId: receipt.uploadId }).expect(202);
    await post(admin, 'complete', { uploadId: recipe.uploadId }).expect(202);
    const dispatched = dispatchedJobSchema
      .array()
      .parse([...member.dispatched, ...admin.dispatched]);
    assert.deepEqual(
      dispatched.map(({ kind, shopId }) => ({ kind, shopId })),
      [
        { kind: 'receipt', shopId: SHOP_ID },
        { kind: 'recipe', shopId: SHOP_ID },
      ],
    );
    for (const app of apps) {
      await post(app, 'download-url', {
        path: receipt.sources[0].storagePath,
      }).expect(200);
      await post(app, 'download-url', {
        path: recipe.sources[0].storagePath,
      }).expect(200);
    }
    await db
      .update(receipts)
      .set({ uploadedBy: otherUploaderId })
      .where(eq(receipts.id, receiptId));
    for (const app of apps) {
      const api = request(app.app.getHttpServer());
      await api
        .get('/api/v1/receipts?search=SECOND-PAGE')
        .set(headers)
        .expect(200)
        .expect(({ body }) => {
          const rows = readTestResponseField(body, 'receipts');
          assert.ok(Array.isArray(rows));
          const list: unknown[] = rows;
          assert.deepEqual(
            list.map((row) => readTestResponseField(row, 'id')),
            [receiptId],
          );
          const first = list[0];
          assert.ok(typeof first === 'object' && first !== null);
          assert.equal('storagePath' in first, false);
        });
      await api
        .get(`/api/v1/receipts/${receiptId}`)
        .set(headers)
        .expect(200)
        .expect(({ body }) => {
          assert.equal(
            readTestResponseField(body, 'receipt', 'uploadedBy'),
            otherUploaderId,
          );
          assert.equal(
            readTestResponseField(body, 'receipt', 'sources', 0, 'storagePath'),
            receipt.sources[0].storagePath,
          );
        });
    }
    const [receiptRow] = await db
      .select()
      .from(receipts)
      .where(eq(receipts.id, receiptId));
    const [recipeRow] = await db
      .select()
      .from(recipes)
      .where(eq(recipes.id, recipeId));
    assert.equal(receiptRow?.status, 'pending');
    assert.equal(recipeRow?.status, 'pending');
    const recipePath = `/api/v1/recipes/${recipeId}`;
    const adminCatalog = request(
      requireTestValue(catalogApps[1]).app.getHttpServer(),
    );
    const recipeMutationHeaders = async () => {
      const snapshot = await adminCatalog
        .get(recipePath)
        .set({ ...headers, 'x-sync-snapshot': 'true' })
        .expect(200);
      const base = Number(readTestResponseField(snapshot.body, 'syncVersion'));
      return {
        ...headers,
        'x-sync-id': randomUUID(),
        'x-sync-version': String(base + 1),
        'x-sync-base-version': String(base),
      };
    };
    const pendingHeaders = await recipeMutationHeaders();
    await adminCatalog
      .post(`${recipePath}/verify`)
      .set(pendingHeaders)
      .send({})
      .expect(409);
    const worker: WorkerDeps = {
      db,
      getObjectBytes: () => {
        const bytes = new Uint8Array(source.byteSize);
        bytes.set([0xff, 0xd8, 0xff, 0xe0]);
        return Promise.resolve(bytes);
      },
      searchProductForCountry: () => () => Promise.resolve([]),
      extractReceipt: () =>
        Promise.resolve({
          merchantName: 'Capture Market',
          receiptDate: null,
          totalAmount: 4,
          taxAmount: null,
          currency: 'USD',
          items: [
            {
              rawName: 'Flour',
              rawMaterialName: 'Flour',
              quantity: 1,
              rawSku: null,
              isSkuEnriched: false,
              rawSrcUnit: 'kg',
              srcUnit: 'kg',
              srcUnitAmount: null,
              baseUnit: null,
              baseUnitAmount: null,
              unitPrice: 4,
              totalPrice: 4,
              confidence: 1,
            },
          ],
        }),
      extractRecipe: () =>
        Promise.resolve({
          name: 'Captured focaccia',
          description: null,
          prepTimeMinutes: 20,
          yieldQuantity: 2,
          yieldUnit: 'portions',
          allergens: ['gluten'],
          steps: [{ stepNumber: 1, instruction: 'Bake.' }],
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
    for (const data of dispatched) {
      const job = {
        id: `upload-${data.uploadId}`,
        data,
        updateProgress: () => Promise.resolve(undefined),
      };
      await runJob(data, job, worker);
    }
    for (const upload of [receipt, recipe]) {
      const original = upload.sources[0];
      const preview = {
        storagePath: `${original.storagePath}.webp`,
        contentType: 'image/webp' as const,
        width: 64,
        height: 64,
      };
      await db
        .update(mediaUploads)
        .set({
          sources: [
            {
              ...source,
              sourceId: original.sourceId,
              storagePath: original.storagePath,
              preview,
            },
          ],
        })
        .where(eq(mediaUploads.id, upload.uploadId));
      for (const app of apps) {
        await post(app, 'download-url', { path: preview.storagePath }).expect(
          200,
        );
      }
    }
    const retiredUploadId = randomUUID();
    const orderPath = `${SHOP_ID}/orders/original.jpg`;
    const orderPreview = `${SHOP_ID}/orders/preview.webp`;
    const retiredColumns =
      await db.execute(sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND ((table_name = 'orders' AND column_name = 'document_url')
        OR (table_name = 'media_uploads' AND column_name = 'order_id'))`);
    assert.equal(retiredColumns.length, 0);
    const retiredSources = JSON.stringify([
      { ...source, sourceId: randomUUID(), storagePath: orderPath },
    ]);
    await assert.rejects(
      db.execute(sql`INSERT INTO media_uploads (id, shop_id, kind, sources)
      VALUES (${retiredUploadId}, ${SHOP_ID}, 'order', ${retiredSources}::jsonb)`),
      (error) => getDatabaseErrorCode(error) === '23514',
    );
    await post(requireTestValue(apps[2]), 'download-url', {
      path: orderPath,
    }).expect(404);
    await post(requireTestValue(apps[2]), 'download-url', {
      path: orderPreview,
    }).expect(404);
    await post(requireTestValue(apps[2]), 'presign', {
      uploadId: retiredUploadId,
    }).expect(404);
    await post(requireTestValue(apps[2]), 'complete', {
      uploadId: retiredUploadId,
    }).expect(404);

    const receiptStatus = await request(member.app.getHttpServer())
      .get(`/api/v1/receipts/${receiptId}/status`)
      .set(headers)
      .expect(200);
    assert.equal(
      readTestResponseField(receiptStatus.body, 'status'),
      'unverified',
    );
    for (const app of catalogApps) {
      await request(app.app.getHttpServer())
        .get(recipePath)
        .set(headers)
        .expect(200)
        .expect(({ body }) => {
          assert.equal(
            readTestResponseField(body, 'recipe', 'name'),
            'Captured focaccia',
          );
          assert.equal(
            readTestResponseField(body, 'recipe', 'status'),
            'unverified',
          );
          assert.equal(
            readTestResponseField(body, 'recipe', 'shopId'),
            SHOP_ID,
          );
          assert.equal(
            readTestResponseField(body, 'recipe', 'sources', 0, 'storagePath'),
            recipe.sources[0].storagePath,
          );
        });
    }
    const editHeaders = await recipeMutationHeaders();
    await adminCatalog
      .patch(recipePath)
      .set(editHeaders)
      .send({ name: 'Reviewed focaccia' })
      .expect(200);
    const verifyHeaders = await recipeMutationHeaders();
    await adminCatalog
      .post(`${recipePath}/verify`)
      .set(verifyHeaders)
      .send({})
      .expect(200)
      .expect(({ body }) => {
        assert.equal(
          readTestResponseField(body, 'recipe', 'status'),
          'verified',
        );
        assert.equal(
          readTestResponseField(body, 'recipe', 'name'),
          'Reviewed focaccia',
        );
      });

    const [foreignReceipt] = await db
      .insert(receipts)
      .values({
        shopId: otherShopId,
      })
      .returning();
    const unboundPath = `${SHOP_ID}/receipts/unbound.jpg`;
    const [unbound] = await db
      .insert(mediaUploads)
      .values({
        shopId: SHOP_ID,
        receiptId: requireTestValue(foreignReceipt).id,
        kind: 'receipt',
        sources: [
          { ...source, sourceId: randomUUID(), storagePath: unboundPath },
        ],
      })
      .returning();
    await post(member, 'complete', {
      uploadId: requireTestValue(unbound).id,
    }).expect(404);
    await post(member, 'presign', {
      uploadId: requireTestValue(unbound).id,
    }).expect(404);
    await post(member, 'download-url', { path: unboundPath }).expect(404);
    assert.equal(member.dispatched.length, 1);
  } finally {
    await Promise.all([...apps, ...catalogApps].map((app) => app.close()));
    await db.delete(shops).where(eq(shops.id, SHOP_ID));
    await db.delete(shops).where(eq(shops.id, otherShopId));
    await db.delete(users).where(eq(users.id, USER_ID));
    await db.delete(users).where(eq(users.id, otherUploaderId));
  }
});

test('recipe and receipt extraction admit five 10 MiB sources but reject a sixth', () => {
  const largestSource = {
    ...requireTestValue(sources[0]),
    byteSize: MAX_SOURCE_BYTES,
  };
  const fiveSources = [...sources, largestSource].map((source) => ({
    ...source,
    byteSize: MAX_SOURCE_BYTES,
  }));
  const sixSources = [...fiveSources, largestSource];
  for (const kind of ['receipt', 'recipe'] as const) {
    assert.equal(
      groupedPresignSchema.safeParse({ kind, sources: fiveSources }).success,
      true,
    );
    assert.equal(
      groupedPresignSchema.safeParse({ kind, sources: sixSources }).success,
      false,
    );
  }
  validateSourceLimits(fiveSources);
  assert.throws(() => {
    validateSourceLimits(sixSources);
  }, /between 1 and 5/);
  assert.throws(() => {
    validateSourceLimits([
      { ...requireTestValue(sources[0]), byteSize: MAX_SOURCE_BYTES + 1 },
    ]);
  }, /10 MB/);
  assert.throws(() => {
    validateSourceLimits([
      { ...requireTestValue(sources[0]), contentType: 'text/html' },
    ]);
  }, /Unsupported/);
});

test('an unavailable usage lookup stops admission before signing or creating a receipt', async () => {
  const h = harness();
  h.db.prepend('insert', 'mediaUploads', [upload()]);
  h.db.prepend('execute', 'sql', []);
  h.db.prepend('execute', 'sql', []);
  let signed = false;
  h.deps.createPresignedUploadUrl = () =>
    asyncTestResult(() => {
      signed = true;
      return 'https://upload.test';
    });
  await assert.rejects(
    presignDocument(h.deps, {
      body: {
        kind: 'receipt',
        sources: [{ contentType: 'image/jpeg', byteSize: 2 }],
      },
      shopId: SHOP,
      userId: USER,
      currency: 'USD',
      role: 'owner',
    }),
    /Usage shop no longer exists/,
  );
  assert.equal(h.db.onlyCallTo('insert', 'mediaUploads').inTransaction, true);
  assert.equal(h.db.callsTo('insert', 'receipts').length, 0);
  assert.equal(h.enqueued.length, 0);
  assert.equal(signed, false);
});

test('completion verifies every source then enqueues one ordered document', async () => {
  const h = harness();
  const result = await completeDocument(h.deps, {
    body: { uploadId: UPLOAD },
    shopId: SHOP,
    role: 'owner',
  });
  assert.equal(result.receiptId, 'receipt-id');
  assert.equal(h.enqueued.length, 1);
  assert.deepEqual(h.enqueued[0], {
    uploadId: UPLOAD,
    shopId: SHOP,
    kind: 'receipt',
    uploadedBy: USER,
    quotaLeaseToken: LEASE,
  });
  assert.equal(h.db.onlyCallTo('update', 'mediaUploads').inTransaction, true);
});

test('missing later source prevents extraction and names the failed source', async () => {
  const h = harness();
  h.deps.getObjectMetadata = (path) =>
    asyncTestResult(() => {
      if (path === requireTestValue(sources[2]).storagePath)
        throw new Error('NotFound');
      return { byteSize: 5, contentType: 'image/jpeg' };
    });
  await assert.rejects(
    completeDocument(h.deps, {
      body: { uploadId: UPLOAD },
      shopId: SHOP,
      role: 'owner',
    }),
    (error: unknown) => {
      if (!(error instanceof Error) || !('details' in error)) return false;
      const { details } = error;
      return (
        typeof details === 'object' &&
        details !== null &&
        'sourceId' in details &&
        details.sourceId === requireTestValue(sources[2]).sourceId
      );
    },
  );
  assert.equal(h.enqueued.length, 0);
  assert.equal(h.db.callsTo('update', 'mediaUploads').length, 0);
});

test('completion rejects actual metadata tampering before enqueue', async () => {
  const h = harness();
  h.deps.getObjectMetadata = () =>
    asyncTestResult(() => ({
      byteSize: MAX_SOURCE_BYTES + 1,
      contentType: 'image/jpeg',
    }));
  await assert.rejects(
    completeDocument(h.deps, {
      body: { uploadId: UPLOAD },
      shopId: SHOP,
      role: 'owner',
    }),
    /declared size or type/,
  );
  assert.equal(h.enqueued.length, 0);
});

test('repeated completion safely redispatches the same durable job identity without exposing jobId', async () => {
  const h = harness(upload({ queuedAt: new Date() }));
  const result = await completeDocument(h.deps, {
    body: { uploadId: UPLOAD },
    shopId: SHOP,
    role: 'owner',
  });
  assert.equal(result.queued, true);
  assert.equal(result.dispatchOutcome, 'reused');
  assert.equal('jobId' in result, false);
  assert.equal(h.enqueued.length, 1);
  assert.equal(
    mediaJobId(
      requireTestValue(h.enqueued[0]).uploadId,
      requireTestValue(h.enqueued[0]).quotaLeaseToken,
    ),
    mediaJobId(UPLOAD, LEASE),
  );
});

test('already processed and optional unavailable completions omit jobId and expose accurate dispatch outcomes', async () => {
  const processed = harness(
    upload({ queuedAt: new Date(), processedAt: new Date() }),
  );
  const alreadyProcessed = await completeDocument(processed.deps, {
    body: { uploadId: UPLOAD },
    shopId: SHOP,
    role: 'owner',
  });
  assert.deepEqual(alreadyProcessed, {
    uploadId: UPLOAD,
    receiptId: 'receipt-id',
    recipeId: null,
    queued: true,
    dispatchOutcome: 'already_processed',
  });
  assert.equal('jobId' in alreadyProcessed, false);
  assert.equal(processed.enqueued.length, 0);

  const unavailable = harness();
  unavailable.deps.enqueueMediaJob = () =>
    Promise.resolve({
      queued: false,
      jobId: null,
      dispatchOutcome: 'unavailable',
      reason: 'queue unavailable',
    });
  const degraded = await completeDocument(unavailable.deps, {
    body: { uploadId: UPLOAD },
    shopId: SHOP,
    role: 'owner',
  });
  assert.deepEqual(degraded, {
    uploadId: UPLOAD,
    receiptId: 'receipt-id',
    recipeId: null,
    queued: false,
    dispatchOutcome: 'unavailable',
    reason: 'queue unavailable',
  });
  assert.equal('jobId' in degraded, false);
});

test('renewing a failed source preserves document, source IDs and successful keys', async () => {
  const h = harness();
  const result = await presignDocument(h.deps, {
    body: {
      uploadId: UPLOAD,
      sourceIds: [requireTestValue(sources[2]).sourceId],
    },
    shopId: SHOP,
    role: 'owner',
    userId: USER,
    currency: 'USD',
  });
  assert.equal(result.uploadId, UPLOAD);
  assert.equal(result.receiptId, 'receipt-id');
  assert.equal(result.sources.length, 1);
  assert.equal(
    result.sources[0]?.storagePath,
    requireTestValue(sources[2]).storagePath,
  );
  assert.equal(h.db.callsTo('insert', 'receipts').length, 0);
  assert.equal(h.db.callsTo('insert', 'mediaUploads').length, 0);
});

test('initial request replay reuses its existing group before creating a business record', async () => {
  const h = harness();
  const result = await presignDocument(h.deps, {
    body: { clientRequestId: UPLOAD, kind: 'receipt', sources },
    shopId: SHOP,
    role: 'owner',
    userId: USER,
    currency: 'USD',
  });
  assert.equal(result.uploadId, UPLOAD);
  assert.deepEqual(
    result.sources.map((source) => source.storagePath),
    sources.map((source) => source.storagePath),
  );
  assert.equal(h.db.callsTo('insert', 'receipts').length, 0);
});

test('initial request replay cannot renew PUT URLs after completion', async () => {
  const h = harness(upload({ queuedAt: new Date() }));
  await assert.rejects(
    presignDocument(h.deps, {
      body: { clientRequestId: UPLOAD, kind: 'receipt', sources },
      shopId: SHOP,
      role: 'owner',
      userId: USER,
      currency: 'USD',
    }),
    /already been submitted/,
  );
});

test('source association tampering cannot sign a foreign shop object', async () => {
  const h = harness(
    upload({
      sources: [
        {
          ...requireTestValue(sources[0]),
          storagePath: 'foreign-shop/receipts/private.jpg',
        },
      ],
    }),
  );
  await assert.rejects(
    presignDocument(h.deps, {
      body: { uploadId: UPLOAD },
      shopId: SHOP,
      role: 'owner',
      userId: USER,
      currency: 'USD',
    }),
    /Upload source not found/,
  );
});

test('dispatch failure leaves a durable readiness intent for a safe completion retry', async () => {
  const h = harness();
  h.deps.enqueueMediaJob = () =>
    asyncTestResult(() => {
      throw new Error('Redis temporarily unavailable');
    });
  await assert.rejects(
    completeDocument(h.deps, {
      body: { uploadId: UPLOAD },
      shopId: SHOP,
      role: 'owner',
    }),
    /Redis/,
  );
  assert.ok(
    h.db.onlyCallTo('update', 'mediaUploads').set?.queuedAt instanceof Date,
  );
});

test('long recipe filenames preserve their unique upload suffix', async () => {
  const h = harness();
  h.db.push('insert', 'mediaUploads', [
    upload({ kind: 'recipe', receiptId: null }),
  ]);
  h.db.push('insert', 'recipes', [{ id: 'recipe-id' }]);
  await presignDocument(h.deps, {
    body: {
      clientRequestId: UPLOAD,
      kind: 'recipe',
      sources: [
        { ...requireTestValue(sources[0]), originalFilename: 'a'.repeat(250) },
      ],
    },
    shopId: SHOP,
    role: 'owner',
    userId: USER,
    currency: 'USD',
  });
  const values = h.db.onlyCallTo('insert', 'recipes').values;
  const inserted = z.object({ name: z.string(), id: z.string() }).parse(values);
  assert.equal(inserted.id, UPLOAD);
  assert.match(inserted.name, new RegExp(`\\(${UPLOAD}\\)$`));
  assert.ok(inserted.name.length <= 200);
});

test('unknown or cross-shop group cannot complete or renew', async () => {
  const h = harness();
  h.db.push('select', 'mediaUploads', []);
  await completeDocument(h.deps, {
    body: { uploadId: UPLOAD },
    shopId: SHOP,
    role: 'owner',
  });
  await assert.rejects(
    presignDocument(h.deps, {
      body: { uploadId: UPLOAD },
      shopId: SHOP,
      role: 'owner',
      userId: USER,
      currency: 'USD',
    }),
    /Upload not found/,
  );
});

test('multi-image/PDF input preserves source order and PDF bytes', async () => {
  const requested: string[] = [];
  const input = await loadDocumentInput(
    {
      getObjectBytes: (path) => {
        requested.push(path);
        const index = sources.findIndex(
          (source) => source.storagePath === path,
        );
        const bytes =
          index === 2
            ? new Uint8Array(PDF_SAMPLE)
            : new Uint8Array([0xff, 0xd8, 0xff, 0xe0, index]);
        return Promise.resolve(bytes);
      },
    },
    { shopId: SHOP, sources },
  );
  assert.deepEqual(
    requested,
    sources.map((source) => source.storagePath),
  );
  assert.deepEqual(
    input.sources?.map((source) => source.mimeType),
    sources.map((source) => source.contentType),
  );
  const parts = documentParts(input);
  assert.equal(parts.filter((part) => part.inlineData).length, 4);
  assert.equal(parts[0]?.text, MULTI_SOURCE_INSTRUCTION);
  assert.match(MULTI_SOURCE_INSTRUCTION, /Preserve legitimate repeated items/);
});

test('a missing source stops the worker before any partial extraction', async () => {
  await assert.rejects(
    loadDocumentInput(
      {
        getObjectBytes: (path) => {
          if (path === requireTestValue(sources[1]).storagePath)
            throw new Error('Missing');
          return Promise.resolve(new Uint8Array(JPEG_SAMPLE));
        },
      },
      { shopId: SHOP, sources },
    ),
    /Missing/,
  );
});

test('durably processed group skips all worker effects after queue redelivery', async () => {
  const h = harness(upload({ processedAt: new Date(), queuedAt: new Date() }));
  await runJob(
    receiptJob,
    {
      updateProgress: () =>
        assert.fail('Processed job must not report progress'),
    },
    inactiveWorker(h.deps.db),
  );
  assert.deepEqual(h.db.callSequence(), ['select:mediaUploads']);
});

test('a one-source group sends one inline part to Gemini', async () => {
  const source = requireTestValue(sources[0]);
  const input = await loadDocumentInput(
    {
      getObjectBytes: () => Promise.resolve(new Uint8Array(JPEG_SAMPLE)),
    },
    { shopId: SHOP, sources: [source] },
  );
  assert.deepEqual(documentParts(input), [
    {
      inlineData: {
        mimeType: source.contentType,
        data: Buffer.from(JPEG_SAMPLE).toString('base64'),
      },
    },
  ]);
});

test('a failed stable queue job is restarted rather than acknowledged without work', async () => {
  let retries = 0;
  let additions = 0;
  const result = await enqueueMediaJobOn(
    {
      getJob: () =>
        Promise.resolve(
          stableQueueJob('failed', () => {
            retries++;
            return Promise.resolve();
          }),
        ),
      add: () => {
        additions++;
        throw new Error('Must reuse the existing job');
      },
    },
    receiptJob,
  );
  assert.equal(result.jobId, mediaJobId(UPLOAD, LEASE));
  assert.equal(retries, 1);
  assert.equal(additions, 0);
});

test('an active stable queue job is not duplicated or restarted', async () => {
  const result = await enqueueMediaJobOn(
    {
      getJob: () =>
        Promise.resolve(
          stableQueueJob('active', () =>
            Promise.reject(new Error('Already running')),
          ),
        ),
      add: () => Promise.reject(new Error('Must reuse the existing job')),
    },
    receiptJob,
  );
  assert.equal(result.jobId, mediaJobId(UPLOAD, LEASE));
});

test('jobs missing a group ID or reservation are rejected before queue or database effects', async () => {
  const forbidden = () =>
    asyncTestResult(() => {
      throw new Error('Queue must not be touched');
    });
  const db = new FakeDb();
  for (const key of ['uploadId', 'quotaLeaseToken']) {
    const data: MediaJobData = { ...receiptJob };
    Object.defineProperty(data, key, { value: undefined });
    await assert.rejects(
      enqueueMediaJobOn({ getJob: forbidden, add: forbidden }, data),
      /Media jobs require an upload ID and quota reservation/,
    );
    await assert.rejects(
      runJob(
        data,
        { updateProgress: () => Promise.resolve(undefined) },
        inactiveWorker(testDatabase(db)),
      ),
      { name: 'UnrecoverableError', message: /quota reservation/ },
    );
  }
  assert.equal(db.calls.length, 0);
});
