import type { ShopRole } from '../src/modules/identity/contracts.js';
/**
 * Order status lifecycle tests for N-103, the order-line recipe name snapshot
 * for N-107, and the sequential invoice numbers / void-instead-of-delete
 * contract for N-105.
 *
 * These drive the NestJS orders controller through the shared domain harness
 * (`scripts/support/ordersApp.ts`), substituting session/shop resolution and a
 * `FakeDb` so no database query or network call is live.
 *
 * The statements a test pins are the statements the route actually sends, so a
 * contract that lives in SQL (the counter increment, the listing's sort keys)
 * fails here instead of only against a database nobody has open.
 */
import { requireTestValue } from './support/requireTestValue.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { orderItems } from '../src/db/schema/index.js';
import { FakeDb } from './support/fakeDb.js';
import { buildOrdersApp, SHOP_ID, TEST_SHOP } from './support/ordersApp.js';
import {
  queueVersionedMutation,
  versionedMutationHeaders,
} from './support/versionedMutation.js';

const RECIPE_ID = '11111111-1111-1111-1111-111111111111';
const ORDER_ID = '44444444-4444-4444-4444-444444444444';

const orderSummary = z.object({
  status: z.string(),
  orderNumber: z.number(),
  items: z.array(z.object({ name: z.string() })).optional(),
});
const singleOrder = z.object({ order: orderSummary });
const orderList = z.object({
  orders: z.array(orderSummary),
  total: z.number(),
});
const orderError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
const validationIssues = z.array(
  z.object({
    path: z.array(z.union([z.string(), z.number()])),
    message: z.string(),
  }),
);

function testResponse(
  response: Awaited<
    ReturnType<Awaited<ReturnType<typeof buildOrdersApp>>['app']['inject']>
  >,
) {
  const body: unknown = response.json();
  return { status: response.statusCode, body };
}

// Database row fixtures include all fields emitted by the shared explicit DTO mapper.
const orderRow = {
  id: ORDER_ID,
  shopId: SHOP_ID,
  userId: null,
  orderNumber: 1,
  customerName: null,
  orderDate: new Date('2026-01-01T00:00:00.000Z'),
  destinationAddress: null,
  deliveryFee: '0.00',
  appliedProfitMargin: null,
  totalCost: '4.00',
  totalAmount: '10.00',
  profitSnapshot: '6.00',
  status: 'processing',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

const recipeRow = {
  id: RECIPE_ID,
  name: 'Focaccia',
  isActive: true,
  status: 'verified',
  prepTimeMinutes: 30,
  yieldQuantity: '4',
  targetMarginPct: null,
};
const reviewedInput = {
  orderDate: '2026-11-20T12:00:00Z',
  deliveryDate: '2026-11-20',
  deliveryFee: 0,
  items: [{ recipeId: RECIPE_ID, quantity: 2, expectedUnitPrice: '4.71' }],
};

function recipeResponses() {
  return {
    'select:shops': [[TEST_SHOP]],
    'select:recipes': [[recipeRow]],
    'select:recipeIngredients': [
      [{ recipeId: RECIPE_ID, quantity: '1.000', averageUnitCost: '2.00' }],
    ],
  };
}

async function harness(
  role: ShopRole = 'owner',
  responses: Record<string, unknown[]> = {},
) {
  const db = new FakeDb({ 'select:shops': [[TEST_SHOP]], ...responses });
  const testApp = await buildOrdersApp(role);
  testApp.use({ db });
  return {
    db,
    async post(url: string, body?: Record<string, unknown>) {
      const response = await testApp.app.inject({
        method: 'POST',
        url,
        payload: {
          customerName: 'Dana',
          destinationAddress: 'Market Street',
          ...body,
        },
      });
      return testResponse(response);
    },
    async verify(headers: Record<string, string>) {
      const response = await testApp.app.inject({
        method: 'POST',
        url: `/api/v1/orders/${ORDER_ID}/verify`,
        headers,
      });
      return testResponse(response);
    },
    async get(url: string) {
      const response = await testApp.app.inject({ method: 'GET', url });
      return testResponse(response);
    },
    async patch(url: string, body: Record<string, unknown>) {
      const response = await testApp.app.inject({
        method: 'PATCH',
        url,
        payload: body,
      });
      return testResponse(response);
    },
    async del(url: string) {
      const response = await testApp.app.inject({ method: 'DELETE', url });
      return testResponse(response);
    },
    close: () => testApp.close(),
  };
}

test('POST /orders always creates processing orders', async () => {
  const h = await harness('owner', {
    ...recipeResponses(),
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          shopId: SHOP_ID,
          status: 'processing',
          orderNumber: 1,
        },
      ],
    ],
    'insert:orderItems': [[]],
  });
  try {
    const { status, body } = await h.post('/api/v1/orders', reviewedInput);
    assert.equal(status, 201);
    assert.equal(singleOrder.parse(body).order.status, 'processing');

    const insert = h.db.onlyCallTo('insert', 'orders');
    assert.equal(
      z.object({ status: z.string() }).parse(insert.values).status,
      'processing',
    );
  } finally {
    await h.close();
  }
});

test('GET /orders returns status and supports ?status filter', async () => {
  const h = await harness('owner', {
    'select:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          status: 'processing',
          totalAmount: '10.00',
          deliveryFee: '0',
          totalCost: '4.00',
        },
      ],
      [{ count: 1 }],
    ],
  });
  try {
    const { status, body } = await h.get('/api/v1/orders?status=processing');
    assert.equal(status, 200);
    assert.equal(
      requireTestValue(orderList.parse(body).orders[0]).status,
      'processing',
    );
    assert.equal(orderList.parse(body).total, 1);
  } finally {
    await h.close();
  }
});

test('GET /orders rejects an unknown status with 400', async () => {
  const h = await harness();
  try {
    const { status, body } = await h.get('/api/v1/orders?status=shipped');
    assert.equal(status, 400);
    assert.equal(orderError.parse(body).error.code, 'VALIDATION_ERROR');
    assert.deepEqual(
      h.db.calls,
      [],
      'a rejected request must not touch the database',
    );
  } finally {
    await h.close();
  }
});

test('POST /orders/:id/verify moves processing -> delivered for Owner and Admin', async () => {
  for (const role of ['owner', 'admin'] as const) {
    const h = await harness(role, {
      'select:orders': [
        [{ ...orderRow, id: ORDER_ID, shopId: SHOP_ID, status: 'processing' }],
      ],
      'update:orders': [
        [{ ...orderRow, id: ORDER_ID, shopId: SHOP_ID, status: 'delivered' }],
      ],
    });
    try {
      const { status, body } = await h.verify(
        queueVersionedMutation(h.db, ORDER_ID),
      );
      assert.equal(status, 200, `role=${role} should be allowed`);
      assert.equal(singleOrder.parse(body).order.status, 'delivered');
      const update = h.db.onlyCallTo('update', 'orders');
      assert.equal(update.inTransaction, true);
      assert.deepEqual(update.set, { status: 'delivered' });
    } finally {
      await h.close();
    }
  }
});

test('POST /orders/:id/verify rejects an already-delivered order with 400', async () => {
  const h = await harness('admin', {
    'select:orders': [
      [{ ...orderRow, id: ORDER_ID, shopId: SHOP_ID, status: 'delivered' }],
    ],
  });
  try {
    const { status, body } = await h.verify(
      queueVersionedMutation(h.db, ORDER_ID),
    );
    assert.equal(status, 400);
    assert.match(orderError.parse(body).error.message, /already delivered/);
    assert.deepEqual(
      h.db.callsTo('update', 'orders'),
      [],
      'a blocked transition must not write',
    );
  } finally {
    await h.close();
  }
});

test('POST /orders/:id/verify reports a concurrent transition as 409', async () => {
  const h = await harness('admin', {
    'select:orders': [
      [{ ...orderRow, id: ORDER_ID, shopId: SHOP_ID, status: 'processing' }],
    ],
    // Cancellation or another verification wins after the initial read.
    'update:orders': [[]],
  });
  try {
    const { status, body } = await h.verify(
      queueVersionedMutation(h.db, ORDER_ID),
    );
    assert.equal(status, 409);
    assert.equal(orderError.parse(body).error.code, 'CONFLICT');
    assert.equal(h.db.callsTo('select', 'orderItems').length, 0);
    assert.equal(h.db.callsTo('update', 'inventoryItems').length, 0);
  } finally {
    await h.close();
  }
});

test('the old order status endpoint is no longer registered', async () => {
  const h = await harness();
  try {
    const result = await h.patch(`/api/v1/orders/${ORDER_ID}/status`, {
      status: 'delivered',
    });
    assert.equal(result.status, 404);
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});

test('POST /orders/:id/verify reads cross-shop access as 404', async () => {
  const h = await harness('owner');
  try {
    const { status, body } = await h.verify(versionedMutationHeaders());
    assert.equal(status, 404);
    assert.equal(orderError.parse(body).error.code, 'NOT_FOUND');
    assert.deepEqual(h.db.callsTo('select', 'orders'), []);
    assert.deepEqual(h.db.callsTo('update', 'orders'), []);
  } finally {
    await h.close();
  }
});

test('GET /orders/:id returns status and the invoice number', async () => {
  const h = await harness('owner', {
    'select:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          shopId: SHOP_ID,
          status: 'delivered',
          orderNumber: 42,
          totalAmount: '10.00',
          deliveryFee: '0',
          totalCost: '4.00',
        },
      ],
    ],
    'select:orderItems': [[]],
  });
  try {
    // The items join reads from `orderItems` first, so the queued rows above
    // land on the order lookup; push the empty items page explicitly.
    const { status, body } = await h.get(`/api/v1/orders/${ORDER_ID}`);
    assert.equal(status, 200);
    assert.equal(singleOrder.parse(body).order.status, 'delivered');
    assert.equal(
      singleOrder.parse(body).order.orderNumber,
      42,
      'the detail view prints the number the invoice carries',
    );
  } finally {
    await h.close();
  }
});

test('POST /orders freezes the recipe name onto every line as it is created', async () => {
  const h = await harness('owner', {
    ...recipeResponses(),
    'update:shops': [[{ lastOrderNumber: 1 }]],
    'insert:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          shopId: SHOP_ID,
          status: 'processing',
          orderNumber: 1,
        },
      ],
    ],
    'insert:orderItems': [[]],
  });
  try {
    const { status } = await h.post('/api/v1/orders', reviewedInput);
    assert.equal(status, 201);

    const lines = z
      .array(z.object({ recipeName: z.string() }))
      .parse(h.db.onlyCallTo('insert', 'orderItems').values);
    assert.equal(lines.length, 1);
    assert.equal(
      lines[0]?.recipeName,
      recipeRow.name,
      'the name is copied out of the catalog row while it is still in hand',
    );
  } finally {
    await h.close();
  }
});

test('GET /orders/:id labels lines directly from saved names', async () => {
  const h = await harness('owner', {
    'select:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          shopId: SHOP_ID,
          status: 'delivered',
          totalAmount: '10.00',
          deliveryFee: '0',
          totalCost: '4.00',
        },
      ],
    ],
    'select:orderItems': [
      [
        {
          id: '77777777-7777-7777-7777-777777777777',
          recipeId: RECIPE_ID,
          name: 'Focaccia',
          quantity: '2.000',
          costComplete: false,
          unitCost: '6.00',
          unitPrice: '9.00',
        },
      ],
    ],
  });
  try {
    const { status, body } = await h.get(`/api/v1/orders/${ORDER_ID}`);
    assert.equal(status, 200);
    assert.equal(
      requireTestValue(singleOrder.parse(body).order.items?.[0]).name,
      'Focaccia',
    );

    const read = h.db.onlyCallTo('select', 'orderItems');
    assert.deepEqual(read.joins, []);
    assert.equal(
      readTestResponseField(read.fields, 'name'),
      orderItems.recipeName,
    );
  } finally {
    await h.close();
  }
});

/* ---------------------------------------------- sequential numbers (N-105) */

test('POST /orders claims the next per-shop number inside the creation transaction', async () => {
  const h = await harness('owner', {
    ...recipeResponses(),
    'update:shops': [[{ lastOrderNumber: 7 }]],
    'insert:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          shopId: SHOP_ID,
          status: 'processing',
          orderNumber: 7,
        },
      ],
    ],
    'insert:orderItems': [[]],
  });
  try {
    const { status, body } = await h.post('/api/v1/orders', reviewedInput);
    assert.equal(status, 201);
    assert.equal(
      singleOrder.parse(body).order.orderNumber,
      7,
      'the number is handed out by the counter, not invented by the row',
    );

    // The counter moves inside the same transaction as the insert, so a create
    // that rolls back takes its number with it and a concurrent create blocks
    // on this row instead of racing past it.
    const bump = h.db.onlyCallTo('update', 'shops');
    assert.equal(bump.inTransaction, true);
    const increment = new PgDialect().sqlToQuery(
      z.instanceof(SQL).parse(bump.set?.lastOrderNumber),
    ).sql;
    assert.match(
      increment,
      /"shops"\."last_order_number" \+ 1/,
      'an increment of the stored value, never a literal the next create could repeat',
    );

    const insert = h.db.onlyCallTo('insert', 'orders');
    assert.equal(insert.inTransaction, true);
    assert.equal(readTestResponseField(insert.values, 'orderNumber'), 7);
  } finally {
    await h.close();
  }
});

test('GET /orders exposes the invoice number and falls back to it for ties', async () => {
  const h = await harness('owner', {
    'select:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          orderNumber: 42,
          status: 'processing',
          totalAmount: '10.00',
          deliveryFee: '0',
          totalCost: '4.00',
        },
      ],
      [{ count: 1 }],
    ],
  });
  try {
    const { status, body } = await h.get('/api/v1/orders');
    assert.equal(status, 200);
    assert.equal(
      requireTestValue(orderList.parse(body).orders[0]).orderNumber,
      42,
      'the list is what an invoice index prints from',
    );

    const read = requireTestValue(h.db.callsTo('select', 'orders')[0]);
    const sortKeys = (read.orderBys ?? []).map(
      (key) => new PgDialect().sqlToQuery(z.instanceof(SQL).parse(key)).sql,
    );
    assert.deepEqual(
      sortKeys,
      ['"orders"."order_date" desc', '"orders"."order_number" desc'],
      'within a day the listing is the sequence itself, not an arbitrary UUID order',
    );
  } finally {
    await h.close();
  }
});

test('GET /orders accepts ?status=cancelled so a void stays findable', async () => {
  const h = await harness('owner', {
    'select:orders': [
      [
        {
          ...orderRow,
          id: ORDER_ID,
          status: 'cancelled',
          orderNumber: 42,
          totalAmount: '10.00',
          deliveryFee: '0',
          totalCost: '4.00',
        },
      ],
      [{ count: 1 }],
    ],
  });
  try {
    const { status, body } = await h.get('/api/v1/orders?status=cancelled');
    assert.equal(status, 200);
    assert.equal(
      requireTestValue(orderList.parse(body).orders[0]).status,
      'cancelled',
    );
    assert.equal(
      requireTestValue(orderList.parse(body).orders[0]).orderNumber,
      42,
    );
  } finally {
    await h.close();
  }
});

test('DELETE /orders/:id is unregistered and cannot change the order', async () => {
  const h = await harness();
  try {
    const { status, body } = await h.del(`/api/v1/orders/${ORDER_ID}`);
    assert.equal(status, 404);
    assert.equal(orderError.parse(body).error.code, 'NOT_FOUND');
    assert.deepEqual(h.db.callsTo('select', 'orders'), []);
    assert.deepEqual(h.db.callsTo('update', 'orders'), []);
    assert.deepEqual(h.db.callsTo('delete', 'orders'), []);
  } finally {
    await h.close();
  }
});

test('POST /orders/:id/verify cannot revive a cancelled order', async () => {
  const h = await harness('admin', {
    'select:orders': [
      [{ ...orderRow, id: ORDER_ID, shopId: SHOP_ID, status: 'cancelled' }],
    ],
  });
  try {
    const { status, body } = await h.verify(
      queueVersionedMutation(h.db, ORDER_ID),
    );
    assert.equal(status, 400);
    assert.match(orderError.parse(body).error.message, /already cancelled/);
    assert.deepEqual(h.db.callsTo('update', 'orders'), []);
  } finally {
    await h.close();
  }
});

/* ------------------------------------------- whole-unit quantities (N-112) */

test('POST /orders rejects fractional, zero and negative quantities before checking prices', async () => {
  const h = await harness();
  try {
    for (const quantity of [1.5, 2.7, 0, -5]) {
      const { status, body } = await h.post('/api/v1/orders', {
        ...reviewedInput,
        items: [{ ...reviewedInput.items[0], quantity }],
      });
      assert.equal(status, 400, `quantity=${quantity} must be rejected`);
      assert.equal(orderError.parse(body).error.code, 'VALIDATION_ERROR');
      assert.deepEqual(
        requireTestValue(
          validationIssues.parse(orderError.parse(body).error.details)[0],
        ).path,
        ['items', 0, 'quantity'],
      );
      assert.match(
        requireTestValue(
          validationIssues.parse(orderError.parse(body).error.details)[0],
        ).message,
        /positive integer/i,
      );
    }
    assert.deepEqual(
      h.db.calls,
      [],
      'a rejected quantity must not reach pricing or writes',
    );
  } finally {
    await h.close();
  }
});

test('POST /orders rejects a price override before pricing', async () => {
  const h = await harness('owner');
  try {
    const result = await h.post('/api/v1/orders', {
      ...reviewedInput,
      items: [{ ...reviewedInput.items[0], unitPrice: 20 }],
    });
    assert.equal(result.status, 400);
    assert.equal(orderError.parse(result.body).error.code, 'VALIDATION_ERROR');
    assert.deepEqual(
      requireTestValue(
        validationIssues.parse(orderError.parse(result.body).error.details)[0],
      ).path,
      ['items', 0],
    );
    assert.match(
      requireTestValue(
        validationIssues.parse(orderError.parse(result.body).error.details)[0],
      ).message,
      /unitPrice/,
    );
    assert.deepEqual(h.db.calls, []);
  } finally {
    await h.close();
  }
});

test('POST /orders returns 400 when computed order totals exceed numeric(10,2) bounds', async () => {
  const expensiveRecipe = {
    ...recipeRow,
    prepTimeMinutes: 0,
    yieldQuantity: '1',
    targetMarginPct: '0',
  };
  const h = await harness('owner', {
    'select:shops': [[TEST_SHOP]],
    'select:recipes': [[expensiveRecipe]],
    'select:recipeIngredients': [
      [
        {
          recipeId: RECIPE_ID,
          quantity: '1.000',
          averageUnitCost: '50000000.00',
        },
      ],
    ],
  });
  try {
    const result = await h.post('/api/v1/orders', {
      orderDate: '2026-11-20T12:00:00Z',
      deliveryDate: '2026-11-20',
      deliveryFee: 0,
      items: [
        {
          recipeId: RECIPE_ID,
          quantity: 3,
          expectedUnitPrice: '50000000.00',
        },
      ],
    });
    assert.equal(result.status, 400);
    assert.equal(orderError.parse(result.body).error.code, 'BAD_REQUEST');
    assert.deepEqual(h.db.callsTo('insert', 'orders'), []);
  } finally {
    await h.close();
  }
});
