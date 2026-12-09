import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { OrdersService } from '../src/modules/orders/orders.service.js';
import { OrdersPersistence } from '../src/modules/orders/orders.persistence.js';
import { OrdersAudit } from '../src/modules/orders/orders.audit.js';
import { createOrderSchema } from '../src/modules/orders/contracts.js';
import { actorFor } from './support/nestOrdersApp.js';
test('business service refuses member fulfillment before touching persistence', async () => {
  const repository = new OrdersPersistence({} as never);
  const service = new OrdersService(repository, new OrdersAudit());
  await assert.rejects(service.cancel(actorFor('member'), '44444444-4444-4444-4444-444444444444',
    { madeItems: false, stockItems: [] }), { statusCode: 403 });
  await assert.rejects(service.verify(actorFor('member'), '44444444-4444-4444-4444-444444444444'), { statusCode: 403 });
});
import request from 'supertest';
import { FakeDb } from './support/fakeDb.js';
import { buildNestOrdersApp, SHOP_ID, USER_ID } from './support/nestOrdersApp.js';
import { queueVersionedMutation, versionedMutationHeaders } from './support/versionedMutation.js';
import type { Order } from '../src/db/schema/orders.js';
const ORDER_ID = '44444444-4444-4444-4444-444444444444';
const RECIPE_ID = '11111111-1111-1111-1111-111111111111';
const storedOrder: Order = {
  profitSnapshot: '6.00',
  cancellationMadeItems: null,
  cancelledAt: null,
  cancelledByUserId: null,
  deliveryDate: null,
  id: ORDER_ID, orderNumber: 1, shopId: SHOP_ID, userId: USER_ID, customerName: 'Dana', orderDate: new Date('2026-01-01T00:00:00Z'), destinationAddress: null, deliveryFee: '5.00', appliedProfitMargin: '30.00', totalCost: '4.00', totalAmount: '15.00', status: 'processing', createdAt: new Date('2026-01-01T00:00:00Z')
};
const auth = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };
const reviewedInput = {
  customerName: 'Dana', destinationAddress: 'Market Street',
  orderDate: '2026-11-20T12:00:00Z', deliveryDate: '2026-11-20', deliveryFee: 0,
  items: [{ recipeId: RECIPE_ID, quantity: 1, expectedUnitPrice: '2.60' }],
};
function pricingResponses() { return { 'select:shops': [[actorFor().shop]], 'select:recipes': [[{
        id: RECIPE_ID, name: 'Focaccia', isActive: true, status: 'verified', prepTimeMinutes: 0, yieldQuantity: '1', targetMarginPct: null
      }]], 'select:recipeIngredients': [[{
        recipeId: RECIPE_ID, quantity: '1', averageUnitCost: '2.00'
      }]] }; }
test('Nest orders preserves list/detail strings, dates, snapshot names and explicit output mapping', async () => {
  const secondOrder = { ...storedOrder, id: '55555555-5555-5555-5555-555555555555', orderNumber: 2 };
  const fake = new FakeDb({
    'select:orders': [[{ ...storedOrder, privateColumn: 'secret' }, secondOrder], [{ count: 2 }], [storedOrder]], 'select:orderItems': [[{
          id: RECIPE_ID, recipeId: RECIPE_ID, name: 'Frozen name', quantity: '2.000', unitCost: '2.00', unitPrice: '5.00'
        }]],
  });
  const h = await buildNestOrdersApp('member', fake as never);
  try {
    const list = await request(h.app.getHttpServer()).get('/api/v1/orders?status=processing').set(auth);
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    assert.equal(fake.callsTo('select', 'orderPayments').length, 1);
    assert.equal(list.body.orders[1].paymentSummary.status, 'unpaid');
    assert.equal('netProfit' in list.body.orders[0], false);
    assert.equal('totalCost' in list.body.orders[0], false);
    assert.equal(list.body.orders[0].totalAmount, '15.00');
    assert.equal(list.body.orders[0].orderDate, '2026-01-01T00:00:00.000Z');
    assert.equal('privateColumn' in list.body.orders[0], false);
    assert.equal('documentUrl' in list.body.orders[0], false);
    assert.equal('sources' in list.body.orders[0], false);
    const detail = await request(h.app.getHttpServer()).get(`/api/v1/orders/${ORDER_ID}`).set(auth);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.order.items[0].name, 'Frozen name');
    assert.equal('unitCost' in detail.body.order.items[0], false);
    assert.equal(detail.body.order.items[0].unitPrice, '5.00');
    assert.equal('documentUrl' in detail.body.order, false);
    assert.equal('sources' in detail.body.order, false);
  }
  finally {
    await h.close();
  }
});
test('Nest create uses transactional invoice numbering, projects Admin totals and rejects the old quote path', async () => {
  const fake = new FakeDb({
    ...pricingResponses(), 'update:shops': [[{ lastOrderNumber: 1 }]], 'insert:orders': [[storedOrder]], 'insert:orderItems': [[]]
  });
  const h = await buildNestOrdersApp('admin', fake as never);
  try {
    const created = await request(h.app.getHttpServer()).post('/api/v1/orders').set(auth)
      .send({ ...reviewedInput, deliveryFee: 5, items: [{ ...reviewedInput.items[0], quantity: 2 }] });
    assert.equal(created.status, 201);
    assert.equal(created.body.order.status, 'processing');
    assert.equal(created.body.totals.totalAmount, 10.2);
    assert.doesNotMatch(created.text, /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/);
    assert.deepEqual(fake.callsTo('execute', 'sql'), []);
    assert.equal(h.audits.length, 1);
    assert.equal((fake.onlyCallTo('insert', 'orders').values as {
      status: string;
    }).status, 'processing');
    assert.equal((fake.onlyCallTo('insert', 'orderItems').values as {
      recipeName: string;
    }[])[0]?.recipeName, 'Focaccia');
  }
  finally {
    await h.close();
  }
});
test('Nest rejects a retired order document field before writing a manual order', async () => {
  const fake = new FakeDb();
  const h = await buildNestOrdersApp('owner', fake as never);
  try {
    const server = h.app.getHttpServer();
    for (const documentUrl of [null, 'https://example.test/order.pdf']) {
      const created = await request(server).post('/api/v1/orders').set(auth).send({
        ...reviewedInput, documentUrl,
      });
      assert.equal(created.status, 400);
      assert.match(created.text, /documentUrl/);
      const edited = await request(server).patch(`/api/v1/orders/${ORDER_ID}`).set(auth)
        .set(versionedMutationHeaders()).send({
          deliveryFee: 0, documentUrl, items: [{ lineId: RECIPE_ID, quantity: 1 }],
        });
      assert.equal(edited.status, 400);
      assert.match(edited.text, /documentUrl/);
    }
    assert.deepEqual(fake.calls, []);
  } finally {
    await h.close();
  }
});

test('Nest verify enforces terminal and compare-and-set errors', async () => {
  const fake = new FakeDb({ 'select:orders': [[storedOrder], [{ ...storedOrder, status: 'delivered' }], [storedOrder]],
    'update:orders': [[{ ...storedOrder, status: 'delivered' }], []] });
  const h = await buildNestOrdersApp('owner', fake as never);
  try {
    const server = h.app.getHttpServer();
    const path = `/api/v1/orders/${ORDER_ID}/verify`;
    const delivered = await request(server).post(path).set(auth).set(queueVersionedMutation(fake, ORDER_ID));
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.order.status, 'delivered');
    const terminal = await request(server).post(path).set(auth).set(queueVersionedMutation(fake, ORDER_ID, 101));
    assert.equal(terminal.status, 400);
    assert.match(terminal.body.error.message, /already delivered/);
    const concurrent = await request(server).post(path).set(auth).set(queueVersionedMutation(fake, ORDER_ID, 101));
    assert.equal(concurrent.status, 409);
    assert.match(concurrent.body.error.message, /changed during verification/);
    assert.equal((await request(server).delete(`/api/v1/orders/${ORDER_ID}`).set(auth)).status, 404);
    assert.deepEqual(h.audits.map(audit => audit.eventType), ['ORDER_DELIVERED']);
  }
  finally {
    await h.close();
  }
});
test('Nest order authorization, missing resources and input validation have stable statuses', async () => {
  const fake = new FakeDb({ 'select:orders': [[]] });
  const h = await buildNestOrdersApp('member', fake as never);
  try {
    const server = h.app.getHttpServer();
    assert.equal((await request(server).get('/api/v1/orders')).status, 401);
    assert.equal((await request(server).get('/api/v1/orders').set({ ...auth, 'x-shop-id': USER_ID })).status, 403);
    assert.equal((await request(server).get('/api/v1/orders/not-id').set(auth)).status, 400);
    assert.equal((await request(server).get(`/api/v1/orders/${ORDER_ID}`).set(auth)).status, 404);
    assert.equal((await request(server).post(`/api/v1/orders/${ORDER_ID}/verify`)
      .set(auth).set(versionedMutationHeaders())).status, 403);
    assert.deepEqual(fake.callSequence(), ['select:orders']);
  }
  finally {
    await h.close();
  }
});

test('delivery dates require valid calendar strings', () => {
  const input = reviewedInput;
  for (const date of ['2024-02-29', '2026-11-20']) {
    assert.equal(createOrderSchema.parse({ ...input, deliveryDate: date }).deliveryDate, date);
  }
  for (const date of ['0000-01-01', '2026-02-29', '2026-11-31', '2026-1-1', '2026-11-20T00:00:00Z', '', null]) {
    assert.equal(createOrderSchema.safeParse({ ...input, deliveryDate: date }).success, false);
  }
});

test('order create persists the requested calendar date and server costing completeness', async () => {
  const fake = new FakeDb({
    ...pricingResponses(), 'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [[{ ...storedOrder, deliveryDate: '2026-11-20' }]], 'insert:orderItems': [[]],
  });
  const h = await buildNestOrdersApp('owner', fake as never);
  try {
    const created = await request(h.app.getHttpServer()).post('/api/v1/orders').set(auth).send({
      ...reviewedInput, orderDate: '2026-11-19T23:30:00-08:00',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.order.deliveryDate, '2026-11-20');
    const order = fake.onlyCallTo('insert', 'orders').values as Record<string, unknown>;
    assert.equal(order.deliveryDate, '2026-11-20');
    assert.equal((order.orderDate as Date).toISOString(), '2026-11-20T07:30:00.000Z');
    const lines = fake.onlyCallTo('insert', 'orderItems').values as Record<string, unknown>[];
    assert.equal(lines[0]?.costComplete, true, 'completeness comes from server costing');
  } finally {
    await h.close();
  }
});

test('list and detail expose unknown saved dates and frozen line completeness', async () => {
  const fake = new FakeDb({
    'select:orders': [[storedOrder], [{ count: 1 }], [storedOrder]],
    'select:orderItems': [[false, true].map((costComplete) => ({
      id: RECIPE_ID, recipeId: RECIPE_ID, name: 'Frozen name', quantity: '1.000', unitCost: '2.00', unitPrice: '5.00', costComplete,
    }))],
  });
  const h = await buildNestOrdersApp('member', fake as never);
  try {
    const list = await request(h.app.getHttpServer()).get('/api/v1/orders').set(auth);
    assert.equal(list.body.orders[0].deliveryDate, null);
    const detail = await request(h.app.getHttpServer()).get(`/api/v1/orders/${ORDER_ID}`).set(auth);
    assert.equal(detail.body.order.deliveryDate, null);
    assert.deepEqual(detail.body.order.items.map((line: { costComplete: boolean }) => line.costComplete), [false, true]);
  } finally {
    await h.close();
  }
});

for (const fee of [0, 2.35, '1.23']) {
  test(`create uses final fee ${String(fee)}`, async () => {
    const fake = new FakeDb({ ...pricingResponses(), 'update:shops': [[{ lastOrderNumber: 1 }]],
      'insert:orders': [[storedOrder]], 'insert:orderItems': [[]] });
    const h = await buildNestOrdersApp('owner', fake as never);
    try {
      const result = await request(h.app.getHttpServer()).post('/api/v1/orders').set(auth)
        .send({ ...reviewedInput, deliveryFee: fee });
      assert.equal(result.status, 201, result.text);
      const { totals } = result.body;
      const expectedFee = Number(fee);
      assert.equal(totals.deliveryFee, expectedFee);
      assert.equal(totals.totalAmount, Number((2.6 + expectedFee).toFixed(2)));
      assert.equal(totals.netProfit, 0.6, 'delivery remains excluded from profit');
      const inserted = fake.onlyCallTo('insert', 'orders').values as Record<string, unknown>;
      assert.equal(inserted.deliveryFee, expectedFee.toFixed(2));
    } finally {
      await h.close();
    }
  });
}

test('final delivery fees reject invalid values before pricing or persistence', async () => {
  const fake = new FakeDb();
  const h = await buildNestOrdersApp('owner', fake as never);
  try {
    for (const fee of ['', null, -1, 1.001, 100000000, '0x10', '1e2', {}]) {
      const result = await request(h.app.getHttpServer()).post('/api/v1/orders').set(auth)
        .send({ ...reviewedInput, deliveryFee: fee });
      assert.equal(result.status, 400, `invalid fee ${JSON.stringify(fee)}`);
    }
    assert.equal(fake.calls.length, 0);
  } finally {
    await h.close();
  }
});
