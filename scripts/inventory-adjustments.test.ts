import type { ShopRole } from '../src/modules/identity/contracts.js';
import { testDatabase } from './support/testDatabase.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCatalogApp } from './support/catalogApp.js';
import { FakeDb } from './support/fakeDb.js';

const ID = '66666666-6666-4666-8666-666666666666';
const KEY = '77777777-7777-4777-8777-777777777777';

test('standalone stock writes are unregistered for every shop role', async () => {
  for (const role of ['member', 'admin', 'owner'] satisfies ShopRole[]) {
    const h = await buildCatalogApp(role);
    const db = new FakeDb();
    h.use({ db });
    try {
      for (const request of [
        {
          method: 'POST',
          url: '/api/v1/inventory',
          payload: {
            name: 'New stock',
            rawMaterialName: 'Flour',
            unit: 'g',
            baseUnit: 'g',
            baseUnitAmount: 1,
            baseUnitCost: 1,
            currentQuantity: 1,
          },
        },
        {
          method: 'PATCH',
          url: `/api/v1/inventory/${ID}`,
          payload: { currentQuantity: 99 },
        },
        { method: 'DELETE', url: `/api/v1/inventory/${ID}` },
      ] as const) {
        const response = await h.app.inject(request);
        assert.equal(
          response.statusCode,
          404,
          `${role}: ${request.method} ${response.body}`,
        );
      }
      assert.deepEqual(db.calls, []);
    } finally {
      await h.close();
    }
  }
});

test('Member cannot submit or replay stock adjustments', async () => {
  const h = await buildCatalogApp('member');
  const db = new FakeDb();
  h.use({ db });
  try {
    for (const retryKey of [KEY, undefined]) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/v1/inventory/adjust',
        headers: retryKey ? { 'idempotency-key': retryKey } : undefined,
        payload: { adjustments: [{ inventoryItemId: ID, deltaQuantity: 2 }] },
      });
      assert.equal(response.statusCode, 403, response.body);
    }
    assert.deepEqual(db.calls, []);
  } finally {
    await h.close();
  }
});
test('stock adjustment uses one transaction and a durable claim before applying stock', async () => {
  const h = await buildCatalogApp();
  const db = new FakeDb({
    'insert:inventoryAdjustmentBatches': [[{ id: KEY }]],
    'select:inventoryItems': [[{ id: ID, currentQuantity: '0' }]],
  });
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/v1/inventory/adjust',
      headers: { 'idempotency-key': KEY },
      payload: { adjustments: [{ inventoryItemId: ID, deltaQuantity: 2 }] },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { adjusted: 1, ids: [ID] });
    assert.equal(db.transactionCount, 1);
    assert.ok(db.calls.every((call) => call.inTransaction));
    assert.equal(db.callSequence()[0], 'insert:inventoryAdjustmentBatches');
    assert.equal(db.callsTo('update', 'inventoryItems').length, 1);
  } finally {
    await h.close();
  }
});

test('duplicate item IDs and malformed retry keys are rejected before any database work', async () => {
  const h = await buildCatalogApp();
  const db = new FakeDb();
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const item = { inventoryItemId: ID, deltaQuantity: 2 };
    for (const [key, adjustments] of [
      [KEY, [item, item]],
      ['invalid', [item]],
    ] as const) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/v1/inventory/adjust',
        headers: { 'idempotency-key': key },
        payload: { adjustments },
      });
      assert.equal(response.statusCode, 400, response.body);
    }
    assert.deepEqual(db.calls, []);
  } finally {
    await h.close();
  }
});

test('missing stock retry keys are rejected before any database work', async () => {
  const h = await buildCatalogApp();
  const db = new FakeDb();
  h.use({ db, deleteObject: () => Promise.resolve(undefined) });
  try {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/v1/inventory/adjust',
      payload: { adjustments: [{ inventoryItemId: ID, deltaQuantity: 2 }] },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(db.calls.length, 0);
    const { adjustInventory } = await import(
      '../src/lib/inventoryAdjustments.js'
    );
    const result: unknown = Reflect.apply(adjustInventory, undefined, [
      testDatabase(db),
      {
        shopId: '22222222-2222-2222-2222-222222222222',
        userId: ID,
        adjustments: [],
      },
    ]);
    assert.ok(result instanceof Promise);
    await assert.rejects(result);
    assert.equal(db.calls.length, 0);
  } finally {
    await h.close();
  }
});
