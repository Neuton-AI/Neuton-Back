import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import request from 'supertest';
import * as tables from '../src/db/schema/index.js';
import type { AuditInput } from '../src/lib/audit.js';
import { apiLogger } from '../src/lib/logger/index.js';
import { escapeLikePattern } from '../src/lib/recipeName.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { InventoryPersistence } from '../src/modules/inventory/inventory.persistence.js';
import { OrdersPersistence } from '../src/modules/orders/orders.persistence.js';
import { ReceiptsPersistence } from '../src/modules/receipts/receipts.persistence.js';
import { ReceiptsService } from '../src/modules/receipts/receipts.service.js';
import { RecipePersistence } from '../src/modules/recipes/recipe.persistence.js';
import { FakeDb } from './support/fakeDb.js';
import { buildNestPhase2App, SHOP_ID } from './support/nestPhase2App.js';
import { TEST_SHOP } from './support/receiptsApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';
import { versionedMutationHeaders } from './support/versionedMutation.js';

const id = '55555555-5555-5555-5555-555555555555';
const path = `/api/v1/receipts/${id}`;
const headers = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };

test('receipt deletion is unregistered and leaves document and sync storage untouched', async () => {
  for (const role of ['member', 'admin', 'owner'] as const) {
    const db = new FakeDb({
      'select:receipts': [[{ id, status: 'unverified' }]],
    });
    const h = await buildNestPhase2App(db, role);
    try {
      await request(h.app.getHttpServer())
        .delete(path)
        .set(headers)
        .expect(404);
      await request(h.app.getHttpServer())
        .delete(path)
        .set(headers)
        .set(versionedMutationHeaders())
        .expect(404);
      assert.deepEqual(db.calls, []);
    } finally {
      await h.close();
    }
  }
});

test('Member can read receipt status and queue count but cannot correct or verify a receipt', async () => {
  const db = new FakeDb({
    'select:receipts': [[{ status: 'unverified' }], [{ count: 2 }]],
  });
  const h = await buildNestPhase2App(db, 'member');
  try {
    const api = request(h.app.getHttpServer());
    await api
      .get(`${path}/status`)
      .set(headers)
      .expect(200)
      .expect(({ body }) => {
        assert.equal(readTestResponseField(body, 'status'), 'unverified');
      });
    await api
      .get('/api/v1/receipts/queue/pending-count')
      .set(headers)
      .expect(200, { pending: 2 });
    await api
      .patch(path)
      .set(headers)
      .set(versionedMutationHeaders())
      .send({ merchantName: 'Late edit' })
      .expect(403);
    await api
      .post(`${path}/verify`)
      .set(headers)
      .set(versionedMutationHeaders())
      .send({ items: [{ id, accepted: true }] })
      .expect(403);
    assert.deepEqual(db.callSequence(), ['select:receipts', 'select:receipts']);
  } finally {
    await h.close();
  }
});

class StubReceiptsPersistence extends ReceiptsPersistence {
  override verify() {
    return Promise.resolve({
      receiptId: id,
      status: 'verified' as const,
      accepted: 3,
      rejected: 1,
      items: [],
    });
  }
}

test('ReceiptsService.verify records RECEIPT_VERIFIED with accepted and rejected counts', async () => {
  const audits: AuditInput[] = [];
  const persistence = new StubReceiptsPersistence();
  const service = new ReceiptsService(persistence, undefined, (input) => {
    audits.push(input);
    return Promise.resolve();
  });
  const actor: ActorContext = {
    shop: TEST_SHOP,
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      email: null,
      fullName: null,
      avatarUrl: null,
    },
    role: 'admin',
    requestId: 'req-1',
    traceId: 'trace-1',
    ipAddress: '127.0.0.1',
    log: apiLogger,
  };

  await service.verify(actor, id, { items: [{ id, accepted: true }] });

  assert.equal(audits.length, 1);
  const [firstAudit] = audits;
  assert.ok(firstAudit);
  assert.equal(firstAudit.eventType, 'RECEIPT_VERIFIED');
  assert.equal(firstAudit.resourceId, id);
  assert.deepEqual(firstAudit.metadata, { accepted: 3, rejected: 1 });
});

test('escapeLikePattern escapes %, _, and \\ literally', () => {
  assert.equal(escapeLikePattern('2% Milk_1\\'), '2\\% Milk\\_1\\\\');
  assert.equal(escapeLikePattern('plain'), 'plain');
});

test('ILIKE search queries match %, _, and trailing \\ literally across receipts, recipes, inventory, and orders', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const database = drizzle(connection, { schema: tables });
  const shopId = randomUUID();
  try {
    await connection`INSERT INTO shops (id, name, slug, country_code) VALUES (${shopId}, 'Escape Test', ${shopId}, 'US')`;
    await connection`
      INSERT INTO receipts (shop_id, merchant_name, status)
      VALUES
        (${shopId}, '2% Dairy Market', 'verified'),
        (${shopId}, '20 Dairy Market', 'verified'),
        (${shopId}, 'Cafe_One\\', 'verified'),
        (${shopId}, 'CafeXOne', 'verified')
    `;
    await connection`
      INSERT INTO recipes (shop_id, name, status, is_active)
      VALUES
        (${shopId}, '2% Milkshake', 'verified', true),
        (${shopId}, '25 Milkshake', 'verified', true),
        (${shopId}, 'Cake_A\\', 'verified', true),
        (${shopId}, 'CakeXA', 'verified', true)
    `;
    await connection`
      INSERT INTO inventory_items (shop_id, name, raw_material_name, unit, base_unit, base_unit_amount, base_unit_cost, is_active)
      VALUES
        (${shopId}, '2% Whole Milk', 'milk', 'l', 'ml', 1000, 0.005, true),
        (${shopId}, '20 Whole Milk', 'milk', 'l', 'ml', 1000, 0.005, true),
        (${shopId}, 'Flour_00\\', 'flour', 'kg', 'g', 1000, 0.005, true),
        (${shopId}, 'FlourX00', 'flour', 'kg', 'g', 1000, 0.005, true)
    `;
    await connection`
      INSERT INTO orders (shop_id, order_number, customer_name, delivery_date, total_cost, total_amount, profit_snapshot, status)
      VALUES
        (${shopId}, 1, '2% Cafe', '2026-11-20', 5.00, 10.00, 5.00, 'processing'),
        (${shopId}, 2, '20 Cafe', '2026-11-20', 5.00, 10.00, 5.00, 'processing'),
        (${shopId}, 3, 'Shop_1\\', '2026-11-20', 5.00, 10.00, 5.00, 'processing'),
        (${shopId}, 4, 'ShopX1', '2026-11-20', 5.00, 10.00, 5.00, 'processing')
    `;

    const receiptsPersistence = new ReceiptsPersistence(database);
    const recipePersistence = new RecipePersistence(database);
    const inventoryPersistence = new InventoryPersistence(database);
    const ordersPersistence = new OrdersPersistence(database);

    const receiptPct = await receiptsPersistence.list(shopId, {
      search: '2%',
      limit: 20,
      offset: 0,
    });
    assert.deepEqual(
      receiptPct.map((row) => row.merchantName),
      ['2% Dairy Market'],
    );
    const receiptEsc = await receiptsPersistence.list(shopId, {
      search: '_One\\',
      limit: 20,
      offset: 0,
    });
    assert.deepEqual(
      receiptEsc.map((row) => row.merchantName),
      ['Cafe_One\\'],
    );

    const recipePct = await recipePersistence.listRecipes(shopId, {
      search: '2%',
      includeInactive: false,
      includeUnverified: false,
    });
    assert.deepEqual(
      recipePct.map((row) => row.name),
      ['2% Milkshake'],
    );
    const recipeEsc = await recipePersistence.listRecipes(shopId, {
      search: '_A\\',
      includeInactive: false,
      includeUnverified: false,
    });
    assert.deepEqual(
      recipeEsc.map((row) => row.name),
      ['Cake_A\\'],
    );

    const invPct = await inventoryPersistence.listInventory(shopId, {
      search: '2%',
      includeInactive: false,
      lowStockOnly: false,
    });
    assert.deepEqual(
      invPct.map((row) => row.name),
      ['2% Whole Milk'],
    );
    const invEsc = await inventoryPersistence.listInventory(shopId, {
      search: '_00\\',
      includeInactive: false,
      lowStockOnly: false,
    });
    assert.deepEqual(
      invEsc.map((row) => row.name),
      ['Flour_00\\'],
    );

    const ordPct = await ordersPersistence.list(shopId, {
      search: '2%',
      limit: 20,
      offset: 0,
    });
    assert.deepEqual(
      ordPct.rows.map((row) => row.customerName),
      ['2% Cafe'],
    );
    const ordEsc = await ordersPersistence.list(shopId, {
      search: '_1\\',
      limit: 20,
      offset: 0,
    });
    assert.deepEqual(
      ordEsc.rows.map((row) => row.customerName),
      ['Shop_1\\'],
    );
  } finally {
    await connection`DELETE FROM shops WHERE id = ${shopId}`;
    await connection.end();
  }
});
