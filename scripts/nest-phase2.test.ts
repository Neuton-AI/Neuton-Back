import { z } from 'zod';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Module } from '@nestjs/common';
import request from 'supertest';
import type { Receipt, ReceiptItem } from '../src/db/schema/receipts.js';
import { createHttpApplication } from '../src/http/application.js';
import { CategoriesModule } from '../src/modules/categories/categories.module.js';
import { InventoryModule } from '../src/modules/inventory/inventory.module.js';
import { ReceiptsModule } from '../src/modules/receipts/receipts.module.js';
import { RecipeModule } from '../src/modules/recipes/recipe.module.js';
import { UploadsModule } from '../src/modules/uploads/uploads.module.js';
import { FakeDb } from './support/fakeDb.js';
import {
  buildNestPhase2App,
  SHOP_ID,
  USER_ID,
} from './support/nestPhase2App.js';
import { queueVersionedMutation } from './support/versionedMutation.js';

const ID = '55555555-5555-5555-5555-555555555555';
const UPLOAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LEASE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const date = new Date('2026-01-01');
const receipt: Receipt = {
  id: ID,
  shopId: SHOP_ID,
  uploadedBy: USER_ID,
  merchantName: 'User merchant',
  merchantAddress: null,
  receiptDate: '2026-01-01',
  paymentMethod: null,
  totalAmount: '12.34',
  taxAmount: '1.00',
  currency: 'USD',
  status: 'unverified',
  progressStage: 'completed',
  progressMessage: null,
  processingStartedAt: date,
  processingDeadline: date,
  errorMessage: null,
  processedAt: date,
  verifiedBy: null,
  verifiedAt: null,
  createdAt: date,
  updatedAt: date,
};
const item: ReceiptItem = {
  id: ID,
  shopId: SHOP_ID,
  receiptId: ID,
  inventoryItemId: null,
  rawName: 'User corrected flour',
  rawMaterialName: 'flour',
  rawSku: null,
  quantity: '2.000',
  unitPrice: '6.1700',
  totalPrice: '12.34',
  rawSrcUnit: 'kg',
  srcUnit: 'kg',
  srcUnitAmount: '1.000',
  baseUnit: 'g',
  baseUnitAmount: '2000.000',
  baseUnitCost: '0.006170',
  confidence: null,
  createdAt: date,
};
const source = {
  sourceId: UPLOAD,
  storagePath: `${SHOP_ID}/receipts/a.jpg`,
  contentType: 'image/jpeg',
  originalFilename: 'receipt.jpg',
  byteSize: 8,
};
const headers = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };

test('production feature modules compose with explicit Nest injection', async () => {
  @Module({
    imports: [
      InventoryModule,
      RecipeModule,
      CategoriesModule,
      ReceiptsModule,
      UploadsModule,
    ],
  })
  class Root {
    readonly marker = true;
  }
  const app = await createHttpApplication(Root, {
    origins: [],
    bodyLimit: 100000,
    rateLimit: { max: 100, windowMs: 60000 },
  });
  try {
    assert.equal(
      (await request(app.getHttpServer()).get('/api/v1/receipts')).status,
      401,
    );
  } finally {
    await app.close();
  }
});
test('Nest receipts preserve explicit decimal/date and reviewed nested fields', async () => {
  const db = new FakeDb({
    'select:receipts': [
      [{ ...receipt, privateColumn: 'hidden' }],
      [receipt],
      [receipt],
      [{ count: 2 }],
    ],
    'select:receiptItems': [[{ ...item, privateColumn: 'hidden' }]],
    'select:mediaUploads': [
      [{ sources: [{ ...source, privateColumn: 'hidden' }] }],
    ],
  });
  const h = await buildNestPhase2App(db, 'member');
  try {
    const list = await request(h.app.getHttpServer())
      .get('/api/v1/receipts')
      .set(headers);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, {
      receipts: [JSON.parse(JSON.stringify(receipt))],
    });
    const detail = await request(h.app.getHttpServer())
      .get(`/api/v1/receipts/${ID}`)
      .set(headers);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body, {
      receipt: {
        ...z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(JSON.stringify(receipt))),
        items: [JSON.parse(JSON.stringify(item))],
        sources: [source],
      },
    });
    const status = await request(h.app.getHttpServer())
      .get(`/api/v1/receipts/${ID}/status`)
      .set(headers);
    assert.equal(status.status, 200);
    assert.equal(
      readTestResponseField(status.body, 'processingStartedAt'),
      date.toISOString(),
    );
    assert.equal('merchantName' in status.body, false);
    assert.deepEqual(
      (
        await request(h.app.getHttpServer())
          .get('/api/v1/receipts/queue/pending-count')
          .set(headers)
      ).body,
      { pending: 2 },
    );
  } finally {
    await h.close();
  }
});
test('Nest grouped uploads reject old payloads and redispatch stable identities after readiness commit', async () => {
  const upload = {
    id: UPLOAD,
    shopId: SHOP_ID,
    uploadedBy: USER_ID,
    kind: 'receipt',
    receiptId: ID,
    recipeId: null,
    orderId: null,
    sources: [source],
    queuedAt: null,
    processedAt: null,
    createdAt: date,
  };
  const db = new FakeDb({
    'select:mediaUploads': [
      [upload],
      [{ ...upload, queuedAt: date }],
      [{ ...upload, queuedAt: date }],
    ],
    'select:documentUsage': Array.from({ length: 3 }, () => [
      { leaseToken: LEASE, leaseUntil: new Date(Date.now() + 60_000) },
    ]),
  });
  const h = await buildNestPhase2App(db);
  try {
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .post('/api/v1/uploads/presign')
          .set(headers)
          .send({ kind: 'receipt', contentType: 'image/jpeg' })
      ).status,
      400,
    );
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .post('/api/v1/uploads/complete')
          .set(headers)
          .send({ kind: 'receipt', storagePath: source.storagePath })
      ).status,
      400,
    );
    assert.equal(db.calls.length, 0);
    const signed = await request(h.app.getHttpServer())
      .post('/api/v1/uploads/presign')
      .set(headers)
      .send({ uploadId: UPLOAD });
    assert.equal(signed.status, 201);
    assert.equal(
      readTestResponseField(signed.body, 'sources', 0, 'sourceId'),
      UPLOAD,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const complete = await request(h.app.getHttpServer())
        .post('/api/v1/uploads/complete')
        .set(headers)
        .send({ uploadId: UPLOAD });
      assert.equal(complete.status, 202);
      assert.equal(readTestResponseField(complete.body, 'uploadId'), UPLOAD);
      assert.equal(readTestResponseField(complete.body, 'queued'), true);
      assert.equal(readTestResponseField(complete.body, 'jobId'), undefined);
      assert.ok(!JSON.stringify(complete.body).includes(LEASE));
    }
    assert.equal(h.dispatched.length, 2);
    for (const rawJob of h.dispatched) {
      const uploadId = readTestResponseField(rawJob, 'uploadId');
      const quotaLeaseToken = readTestResponseField(rawJob, 'quotaLeaseToken');
      assert.equal(uploadId, UPLOAD);
      assert.equal(quotaLeaseToken, LEASE);
    }
    assert.equal(
      (
        await request(h.app.getHttpServer())
          .post('/api/v1/uploads/download-url')
          .set(headers)
          .send({ path: 'foreign/private.jpg' })
      ).status,
      403,
    );
  } finally {
    await h.close();
  }
});
test('Nest rejects new and existing order uploads before signing or dispatch', async () => {
  const upload = {
    id: UPLOAD,
    shopId: SHOP_ID,
    uploadedBy: USER_ID,
    kind: 'order',
    receiptId: null,
    recipeId: null,
    orderId: ID,
    sources: [source],
    queuedAt: null,
  };
  const db = new FakeDb({
    'select:mediaUploads': [
      [upload],
      [upload],
      [{ ...upload, queuedAt: date }],
    ],
  });
  const owner = await buildNestPhase2App(db);
  try {
    const post = (action: string, body: object) =>
      request(owner.app.getHttpServer())
        .post(`/api/v1/uploads/${action}`)
        .set(headers)
        .send(body);
    await post('presign', {
      kind: 'order',
      orderId: ID,
      sources: [source],
    }).expect(400);
    await post('presign', {
      kind: 'receipt',
      orderId: ID,
      sources: [source],
    }).expect(400);
    assert.deepEqual(db.callSequence(), []);

    await post('presign', { uploadId: UPLOAD }).expect(400);
    await post('complete', { uploadId: UPLOAD }).expect(400);
    await post('complete', { uploadId: UPLOAD }).expect(400);
    assert.deepEqual(db.callSequence(), [
      'select:mediaUploads',
      'select:mediaUploads',
      'select:mediaUploads',
    ]);
    assert.deepEqual(owner.dispatched, []);
  } finally {
    await owner.close();
  }
});

test('a Member can complete a receipt but cannot submit a recipe or override the saved kind', async () => {
  const receiptUpload = {
    id: UPLOAD,
    shopId: SHOP_ID,
    uploadedBy: USER_ID,
    kind: 'receipt',
    receiptId: ID,
    recipeId: null,
    orderId: null,
    sources: [source],
    queuedAt: null,
  };
  const recipeUpload = {
    ...receiptUpload,
    kind: 'recipe',
    receiptId: null,
    recipeId: ID,
  };
  const db = new FakeDb({
    'select:mediaUploads': [[recipeUpload], [recipeUpload], [receiptUpload]],
    'select:documentUsage': [
      [{ leaseToken: LEASE, leaseUntil: new Date(Date.now() + 60_000) }],
    ],
  });
  const member = await buildNestPhase2App(db, 'member');
  try {
    const post = (action: string, body: object) =>
      request(member.app.getHttpServer())
        .post(`/api/v1/uploads/${action}`)
        .set(headers)
        .send(body);
    assert.equal(
      (await post('presign', { kind: 'recipe', sources: [source] })).status,
      403,
    );
    assert.equal((await post('presign', { uploadId: UPLOAD })).status, 403);
    assert.equal(
      (await post('complete', { uploadId: UPLOAD, kind: 'receipt' })).status,
      400,
    );
    assert.equal((await post('complete', { uploadId: UPLOAD })).status, 403);
    assert.equal(member.dispatched.length, 0);
    assert.equal((await post('complete', { uploadId: UPLOAD })).status, 202);
    assert.equal(member.dispatched.length, 1);
  } finally {
    await member.close();
  }
});
test('Nest rejects verification before a receipt finishes extraction', async () => {
  const db = new FakeDb({
    'select:receipts': [[{ ...receipt, status: 'pending' }]],
  });
  const owner = await buildNestPhase2App(db);
  try {
    const response = await request(owner.app.getHttpServer())
      .post(`/api/v1/receipts/${ID}/verify`)
      .set(headers)
      .set(queueVersionedMutation(db, ID))
      .send({ items: [{ id: ID, accepted: true }] })
      .expect(409);
    assert.match(
      z
        .string()
        .parse(readTestResponseField(response.body, 'error', 'message')),
      /extraction/i,
    );
    const statements = db.callSequence();
    assert.deepEqual(
      statements.filter((statement) => statement !== 'execute:sql'),
      ['select:receipts'],
    );
    assert.equal(statements.at(-1), 'select:receipts');
  } finally {
    await owner.close();
  }
});
