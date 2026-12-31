import { z } from 'zod';
import { testDatabase } from './support/testDatabase.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../src/db/client.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { createOrderSchema } from '../src/modules/orders/contracts.js';
import { OrdersAudit } from '../src/modules/orders/orders.audit.js';
import { OrdersPersistence } from '../src/modules/orders/orders.persistence.js';
import { OrdersService } from '../src/modules/orders/orders.service.js';
import {
  actorFor,
  buildNestOrdersApp,
  SHOP_ID,
  USER_ID,
} from './support/nestOrdersApp.js';

test('business service refuses member fulfillment before touching persistence', async () => {
  const repository = new OrdersPersistence(testDatabase({}));
  const service = new OrdersService(repository, new OrdersAudit());
  await assert.rejects(
    service.cancel(actorFor('member'), '44444444-4444-4444-4444-444444444444', {
      madeItems: false,
      stockItems: [],
    }),
    { statusCode: 403 },
  );
  await assert.rejects(
    service.verify(actorFor('member'), '44444444-4444-4444-4444-444444444444'),
    { statusCode: 403 },
  );
});

import request from 'supertest';
import type { Order } from '../src/db/schema/orders.js';
import { FakeDb } from './support/fakeDb.js';

import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const ORDER_ID = '44444444-4444-4444-4444-444444444444';
const RECIPE_ID = '11111111-1111-1111-1111-111111111111';
const storedOrder: Order = {
  profitSnapshot: '6.00',
  cancellationMadeItems: null,
  cancelledAt: null,
  cancelledByUserId: null,
  deliveryDate: null,
  id: ORDER_ID,
  orderNumber: 1,
  shopId: SHOP_ID,
  userId: USER_ID,
  customerName: 'Dana',
  orderDate: new Date('2026-01-01T00:00:00Z'),
  destinationAddress: null,
  deliveryFee: '5.00',
  appliedProfitMargin: '30.00',
  totalCost: '4.00',
  totalAmount: '15.00',
  status: 'processing',
  createdAt: new Date('2026-01-01T00:00:00Z'),
};
const auth = { cookie: '__Host-neuton-session=test', 'x-shop-id': SHOP_ID };
const reviewedInput = {
  customerName: 'Dana',
  destinationAddress: 'Market Street',
  orderDate: '2026-11-20T12:00:00Z',
  deliveryDate: '2026-11-20',
  deliveryFee: 0,
  items: [{ recipeId: RECIPE_ID, quantity: 1, expectedUnitPrice: '2.60' }],
};

function captureOrderLogs() {
  const records: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, record) => records.push(record) },
    {},
    'debug',
  );
  return { logger, records };
}

function pricingResponses() {
  return {
    'select:shops': [[actorFor().shop]],
    'select:recipes': [
      [
        {
          id: RECIPE_ID,
          name: 'Focaccia',
          isActive: true,
          status: 'verified',
          prepTimeMinutes: 0,
          yieldQuantity: '1',
          targetMarginPct: null,
        },
      ],
    ],
    'select:recipeIngredients': [
      [
        {
          recipeId: RECIPE_ID,
          quantity: '1',
          averageUnitCost: '2.00',
        },
      ],
    ],
  };
}
test('Nest orders preserves list/detail strings, dates, snapshot names and explicit output mapping', async () => {
  const secondOrder = {
    ...storedOrder,
    id: '55555555-5555-5555-5555-555555555555',
    orderNumber: 2,
  };
  const fake = new FakeDb({
    'select:orders': [
      [{ ...storedOrder, privateColumn: 'secret' }, secondOrder],
      [{ count: 2 }],
      [storedOrder],
    ],
    'select:orderItems': [
      [
        {
          id: RECIPE_ID,
          recipeId: RECIPE_ID,
          name: 'Frozen name',
          quantity: '2.000',
          unitCost: '2.00',
          unitPrice: '5.00',
        },
      ],
    ],
  });
  const h = await buildNestOrdersApp('member', fake);
  try {
    const list = await request(h.app.getHttpServer())
      .get('/api/v1/orders?status=processing')
      .set(auth);
    assert.equal(list.status, 200);
    assert.equal(readTestResponseField(list.body, 'total'), 2);
    assert.equal(fake.callsTo('select', 'orderPayments').length, 1);
    assert.equal(
      readTestResponseField(list.body, 'orders', 1, 'paymentSummary', 'status'),
      'unpaid',
    );
    const listed = z
      .looseObject({})
      .parse(readTestResponseField(list.body, 'orders', 0));
    assert.equal('netProfit' in listed, false);
    assert.equal('totalCost' in listed, false);
    assert.equal(
      readTestResponseField(list.body, 'orders', 0, 'totalAmount'),
      '15.00',
    );
    assert.equal(
      readTestResponseField(list.body, 'orders', 0, 'orderDate'),
      '2026-01-01T00:00:00.000Z',
    );
    assert.equal('privateColumn' in listed, false);
    assert.equal('documentUrl' in listed, false);
    assert.equal('sources' in listed, false);
    const detail = await request(h.app.getHttpServer())
      .get(`/api/v1/orders/${ORDER_ID}`)
      .set(auth);
    assert.equal(detail.status, 200);
    assert.equal(
      readTestResponseField(detail.body, 'order', 'items', 0, 'name'),
      'Frozen name',
    );
    const item = z
      .looseObject({})
      .parse(readTestResponseField(detail.body, 'order', 'items', 0));
    assert.equal('unitCost' in item, false);
    assert.equal(
      readTestResponseField(detail.body, 'order', 'items', 0, 'unitPrice'),
      '5.00',
    );
    const order = z
      .looseObject({})
      .parse(readTestResponseField(detail.body, 'order'));
    assert.equal('documentUrl' in order, false);
    assert.equal('sources' in order, false);
  } finally {
    await h.close();
  }
});
test('Nest create uses transactional invoice numbering, projects Admin totals and rejects the old quote path', async () => {
  const fake = new FakeDb({
    ...pricingResponses(),
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [[storedOrder]],
    'insert:orderItems': [[]],
  });
  const h = await buildNestOrdersApp('admin', fake);
  try {
    const created = await request(h.app.getHttpServer())
      .post('/api/v1/orders')
      .set(auth)
      .send({
        ...reviewedInput,
        deliveryFee: 5,
        items: [{ ...reviewedInput.items[0], quantity: 2 }],
      });
    assert.equal(created.status, 201);
    assert.equal(
      readTestResponseField(created.body, 'order', 'status'),
      'processing',
    );
    assert.equal(
      readTestResponseField(created.body, 'totals', 'totalAmount'),
      10.2,
    );
    assert.doesNotMatch(
      created.text,
      /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
    );
    assert.deepEqual(fake.callsTo('execute', 'sql'), []);
    assert.equal(h.audits.length, 1);
    assert.equal(
      readTestResponseField(
        fake.onlyCallTo('insert', 'orders').values,
        'status',
      ),
      'processing',
    );
    assert.equal(
      readTestResponseField(
        fake.onlyCallTo('insert', 'orderItems').values,
        0,
        'recipeName',
      ),
      'Focaccia',
    );
  } finally {
    await h.close();
  }
});
test('Nest rejects a retired order document field before writing a manual order', async () => {
  const fake = new FakeDb();
  const h = await buildNestOrdersApp('owner', fake);
  try {
    const server = h.app.getHttpServer();
    for (const documentUrl of [null, 'https://example.test/order.pdf']) {
      const created = await request(server)
        .post('/api/v1/orders')
        .set(auth)
        .send({
          ...reviewedInput,
          documentUrl,
        });
      assert.equal(created.status, 400);
      assert.match(created.text, /documentUrl/);
      const edited = await request(server)
        .patch(`/api/v1/orders/${ORDER_ID}`)
        .set(auth)
        .set(versionedMutationHeaders())
        .send({
          deliveryFee: 0,
          documentUrl,
          items: [{ lineId: RECIPE_ID, quantity: 1 }],
        });
      assert.equal(edited.status, 400);
      assert.match(edited.text, /documentUrl/);
    }
    assert.deepEqual(fake.calls, []);
  } finally {
    await h.close();
  }
});

test('a committed order has one completion and one independent audit failure', async (t) => {
  const fake = new FakeDb({
    ...pricingResponses(),
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [[storedOrder]],
    'insert:orderItems': [[]],
  });
  const { logger, records } = captureOrderLogs();
  const h = await buildNestOrdersApp('admin', fake, logger);
  t.after(() => h.close());
  const privateFailure = 'customer@example.test Market Street';
  const auditWrite = t.mock.method(db, 'insert', () => {
    throw Object.assign(new Error(privateFailure), { code: '23503' });
  });
  const audit = new OrdersAudit();
  t.mock.method(h.app.get(OrdersAudit), 'record', audit.record.bind(audit));

  const created = await request(h.app.getHttpServer())
    .post('/api/v1/orders')
    .set(auth)
    .send(reviewedInput);
  assert.equal(created.status, 201, created.text);
  assert.equal(fake.callsTo('insert', 'orders').length, 1);
  assert.equal(auditWrite.mock.callCount(), 1);
  assert.deepEqual(
    records.map(({ event }) => event),
    ['independent_failure_recorded', 'http_request_completed'],
  );
  const [failure, completion] = records;
  assert.ok(failure && completion);
  assert.equal(failure.requestId, completion.diagnosticId);
  assert.equal(failure.operation, 'order.create');
  assert.equal(failure.failureKind, 'audit');
  assert.equal(failure.reason, 'audit_write_failed');
  assert.equal(failure.errorCode, 'AUDIT_WRITE_FAILED');
  assert.equal(failure.sqlState, '23503');
  assert.equal(failure.shopId, SHOP_ID);
  assert.equal(failure.userId, USER_ID);
  assert.equal(completion.outcome, 'success');
  assert.equal(completion.shopId, SHOP_ID);
  assert.doesNotMatch(
    JSON.stringify(records),
    /customer@example\.test|Market Street|Dana/,
  );
});

test('a failed committed order effect has one record alongside the successful request', async (t) => {
  const fake = new FakeDb({
    'select:orders': [[storedOrder]],
    'update:orders': [[{ ...storedOrder, status: 'delivered' }]],
  });
  const { logger, records } = captureOrderLogs();
  const h = await buildNestOrdersApp('owner', fake, logger);
  t.after(() => h.close());
  const audit = t.mock.method(h.app.get(OrdersAudit), 'record', () =>
    Promise.reject(new Error('private order effect payload')),
  );
  const headers = queueVersionedMutation(fake, ORDER_ID);
  const response = await request(h.app.getHttpServer())
    .post(`/api/v1/orders/${ORDER_ID}/verify`)
    .set(auth)
    .set(headers);

  assert.equal(response.status, 200, response.text);
  assert.equal(audit.mock.callCount(), 1);
  assert.equal(fake.callsTo('update', 'orders').length, 1);
  assert.deepEqual(
    records.map(({ event }) => event),
    ['independent_failure_recorded', 'http_request_completed'],
  );
  const [failure, completion] = records;
  assert.ok(failure && completion);
  assert.equal(failure.requestId, completion.diagnosticId);
  assert.equal(failure.mutationId, headers['x-sync-id']);
  assert.equal(failure.failureKind, 'post_commit');
  assert.equal(failure.reason, 'post_commit_failed');
  assert.equal(completion.outcome, 'success');
  assert.doesNotMatch(JSON.stringify(records), /private order effect payload/);
});

test('Nest verify enforces terminal and compare-and-set errors', async () => {
  const fake = new FakeDb({
    'select:orders': [
      [storedOrder],
      [{ ...storedOrder, status: 'delivered' }],
      [storedOrder],
    ],
    'update:orders': [[{ ...storedOrder, status: 'delivered' }], []],
  });
  const h = await buildNestOrdersApp('owner', fake);
  try {
    const server = h.app.getHttpServer();
    const path = `/api/v1/orders/${ORDER_ID}/verify`;
    const delivered = await request(server)
      .post(path)
      .set(auth)
      .set(queueVersionedMutation(fake, ORDER_ID));
    assert.equal(delivered.status, 200);
    assert.equal(
      readTestResponseField(delivered.body, 'order', 'status'),
      'delivered',
    );
    const terminal = await request(server)
      .post(path)
      .set(auth)
      .set(queueVersionedMutation(fake, ORDER_ID, 101));
    assert.equal(terminal.status, 400);
    assert.match(
      z
        .string()
        .parse(readTestResponseField(terminal.body, 'error', 'message')),
      /already delivered/,
    );
    const concurrent = await request(server)
      .post(path)
      .set(auth)
      .set(queueVersionedMutation(fake, ORDER_ID, 101));
    assert.equal(concurrent.status, 409);
    assert.match(
      z
        .string()
        .parse(readTestResponseField(concurrent.body, 'error', 'message')),
      /changed during verification/,
    );
    assert.equal(
      (await request(server).delete(`/api/v1/orders/${ORDER_ID}`).set(auth))
        .status,
      404,
    );
    assert.deepEqual(
      h.audits.map((audit) => audit.eventType),
      ['ORDER_DELIVERED'],
    );
  } finally {
    await h.close();
  }
});
test('Nest order authorization, missing resources and input validation have stable statuses', async () => {
  const fake = new FakeDb({ 'select:orders': [[]] });
  const { logger, records } = captureOrderLogs();
  const h = await buildNestOrdersApp('member', fake, logger);
  try {
    const server = h.app.getHttpServer();
    assert.equal((await request(server).get('/api/v1/orders')).status, 401);
    const denied = await request(server)
      .get('/api/v1/orders')
      .set({ ...auth, 'x-shop-id': USER_ID });
    assert.equal(denied.status, 403);
    const diagnosticId = readTestResponseField(
      denied.body,
      'error',
      'diagnosticId',
    );
    const owned = records.filter((record) => record.requestId === diagnosticId);
    assert.equal(owned.length, 1);
    const [completion] = owned;
    assert.ok(completion);
    assert.equal(completion.event, 'http_request_completed');
    assert.equal(completion.reason, 'permission_denied');
    assert.equal(completion.userId, USER_ID);
    assert.equal(completion.shopId, undefined);
    assert.equal(
      (await request(server).get('/api/v1/orders/not-id').set(auth)).status,
      400,
    );
    assert.equal(
      (await request(server).get(`/api/v1/orders/${ORDER_ID}`).set(auth))
        .status,
      404,
    );
    assert.equal(
      (
        await request(server)
          .post(`/api/v1/orders/${ORDER_ID}/verify`)
          .set(auth)
          .set(versionedMutationHeaders())
      ).status,
      403,
    );
    assert.deepEqual(fake.callSequence(), ['select:orders']);
  } finally {
    await h.close();
  }
});

test('delivery dates require valid calendar strings', () => {
  const input = reviewedInput;
  for (const date of ['2024-02-29', '2026-11-20']) {
    assert.equal(
      createOrderSchema.parse({ ...input, deliveryDate: date }).deliveryDate,
      date,
    );
  }
  for (const date of [
    '0000-01-01',
    '2026-02-29',
    '2026-11-31',
    '2026-1-1',
    '2026-11-20T00:00:00Z',
    '',
    null,
  ]) {
    assert.equal(
      createOrderSchema.safeParse({ ...input, deliveryDate: date }).success,
      false,
    );
  }
});

test('order create persists the requested calendar date and server costing completeness', async () => {
  const fake = new FakeDb({
    ...pricingResponses(),
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [[{ ...storedOrder, deliveryDate: '2026-11-20' }]],
    'insert:orderItems': [[]],
  });
  const h = await buildNestOrdersApp('owner', fake);
  try {
    const created = await request(h.app.getHttpServer())
      .post('/api/v1/orders')
      .set(auth)
      .send({
        ...reviewedInput,
        orderDate: '2026-11-19T23:30:00-08:00',
      });
    assert.equal(created.status, 201);
    assert.equal(
      readTestResponseField(created.body, 'order', 'deliveryDate'),
      '2026-11-20',
    );
    const order = z
      .object({ deliveryDate: z.string(), orderDate: z.date() })
      .parse(fake.onlyCallTo('insert', 'orders').values);
    assert.equal(order.deliveryDate, '2026-11-20');
    assert.equal(order.orderDate.toISOString(), '2026-11-20T07:30:00.000Z');
    const lines = z
      .array(z.object({ costComplete: z.boolean() }))
      .parse(fake.onlyCallTo('insert', 'orderItems').values);
    assert.equal(
      lines[0]?.costComplete,
      true,
      'completeness comes from server costing',
    );
  } finally {
    await h.close();
  }
});

test('list and detail expose unknown saved dates and frozen line completeness', async () => {
  const fake = new FakeDb({
    'select:orders': [[storedOrder], [{ count: 1 }], [storedOrder]],
    'select:orderItems': [
      [false, true].map((costComplete) => ({
        id: RECIPE_ID,
        recipeId: RECIPE_ID,
        name: 'Frozen name',
        quantity: '1.000',
        unitCost: '2.00',
        unitPrice: '5.00',
        costComplete,
      })),
    ],
  });
  const h = await buildNestOrdersApp('member', fake);
  try {
    const list = await request(h.app.getHttpServer())
      .get('/api/v1/orders')
      .set(auth);
    assert.equal(
      readTestResponseField(list.body, 'orders', 0, 'deliveryDate'),
      null,
    );
    const detail = await request(h.app.getHttpServer())
      .get(`/api/v1/orders/${ORDER_ID}`)
      .set(auth);
    assert.equal(
      readTestResponseField(detail.body, 'order', 'deliveryDate'),
      null,
    );
    assert.deepEqual(
      z
        .array(z.object({ costComplete: z.boolean() }))
        .parse(readTestResponseField(detail.body, 'order', 'items'))
        .map((line) => line.costComplete),
      [false, true],
    );
  } finally {
    await h.close();
  }
});

for (const fee of [0, 2.35, '1.23']) {
  test(`create uses final fee ${String(fee)}`, async () => {
    const fake = new FakeDb({
      ...pricingResponses(),
      'update:shops': [[{ lastOrderNumber: 1 }]],
      'insert:orders': [[storedOrder]],
      'insert:orderItems': [[]],
    });
    const h = await buildNestOrdersApp('owner', fake);
    try {
      const result = await request(h.app.getHttpServer())
        .post('/api/v1/orders')
        .set(auth)
        .send({ ...reviewedInput, deliveryFee: fee });
      assert.equal(result.status, 201, result.text);
      const totals = z
        .looseObject({})
        .parse(readTestResponseField(result.body, 'totals'));
      const expectedFee = Number(fee);
      assert.equal(totals.deliveryFee, expectedFee);
      assert.equal(totals.totalAmount, Number((2.6 + expectedFee).toFixed(2)));
      assert.equal(
        totals.netProfit,
        0.6,
        'delivery remains excluded from profit',
      );
      const inserted = fake.onlyCallTo('insert', 'orders').values;
      assert.equal(
        readTestResponseField(inserted, 'deliveryFee'),
        expectedFee.toFixed(2),
      );
    } finally {
      await h.close();
    }
  });
}

test('final delivery fees reject invalid values before pricing or persistence', async () => {
  const fake = new FakeDb();
  const h = await buildNestOrdersApp('owner', fake);
  try {
    for (const fee of ['', null, -1, 1.001, 100000000, '0x10', '1e2', {}]) {
      const result = await request(h.app.getHttpServer())
        .post('/api/v1/orders')
        .set(auth)
        .send({ ...reviewedInput, deliveryFee: fee });
      assert.equal(result.status, 400, `invalid fee ${JSON.stringify(fee)}`);
    }
    assert.equal(fake.calls.length, 0);
  } finally {
    await h.close();
  }
});
