import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import * as schema from '../src/db/schema/index.js';
import {
  countedAsSale,
  countedAsSpend,
  expenseTotalsFields,
  PERIOD_DAYS,
  periodStart,
  previousPeriodStart,
  receiptSpendDay,
  spentSince,
  trendPercent,
} from '../src/modules/analytics/analytics.persistence.js';
import { FakeDb, type FakeResponses } from './support/fakeDb.js';
import { orderRow } from './support/orderFixture.js';
import { requireTestValue } from './support/requireTestValue.js';
import { buildSyncApplication } from './support/syncApp.js';
import {
  buildAnalyticsApp,
  NOW,
  SHOP_ID,
  TEST_SHOP,
} from './support/testApp.js';
/**
 * Analytics aggregation tests for N-21a.
 *
 * These drive the NestJS analytics controller through the shared domain harness
 * (`scripts/support/testApp.ts`), substituting session/shop resolution, a
 * `FakeDb`, and a pinned clock so no database query, clock read, or network
 * call is live.
 *
 * The database answers from a per-table FIFO of scripted rows. A dashboard read
 * issues several statements against the same table, so the queue order encodes
 * the query order; `pins the dashboard query count` asserts that order so a
 * change in query shape fails loudly instead of silently re-labelling fixtures.
 */
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const dashboardResponse = z.object({
  period: z.string(),
  range: z.unknown(),
  summary: z.looseObject({
    expenses: z.number(),
    netProfit: z.number(),
    profitMarginPercent: z.number(),
    undatedExpenses: z.unknown(),
  }),
  trend: z.looseObject({ profitPercent: z.number() }),
  graph: z.array(
    z.looseObject({
      date: z.string(),
      expenses: z.number(),
      netProfit: z.number(),
    }),
  ),
  topItem: z.unknown(),
  orderProfitability: z.unknown(),
  lowStock: z.unknown(),
});

const recentOrdersResponse = z.object({
  orders: z.array(
    z.object({
      id: z.string(),
      netProfit: z.number(),
      totalAmount: z.string(),
    }),
  ),
});

const analyticsError = z.object({ error: z.object({ code: z.string() }) });
const redactedRecentOrders = z.object({
  orders: z.array(z.object({ id: z.string(), totalAmount: z.string() })),
});
const dashboardFinancials = z.object({
  summary: z.object({ revenue: z.number(), netProfit: z.number() }),
  graph: z.array(z.object({ netProfit: z.number() })),
  topItem: z.object({ name: z.string(), netProfit: z.number() }),
  orderProfitability: z.object({ median: z.number() }),
});

async function harness(responses: FakeResponses = {}) {
  const db = new FakeDb(responses);
  const testApp = await buildAnalyticsApp();
  testApp.use({ db, now: () => NOW });

  async function get(url: string) {
    const response = await testApp.app.inject({ method: 'GET', url });
    const body: unknown = response.json();
    return { status: response.statusCode, body };
  }

  return {
    db,
    get,
    async dashboard(url = '/api/v1/analytics/dashboard') {
      const { status, body } = await get(url);
      return { status, body: dashboardResponse.parse(body) };
    },
    close: () => testApp.close(),
  };
}

/* ------------------------------------------------------------------ helpers */

test('periodStart opens an inclusive window of exactly PERIOD_DAYS days', () => {
  const today = Date.UTC(
    NOW.getUTCFullYear(),
    NOW.getUTCMonth(),
    NOW.getUTCDate(),
  );
  const periods: Array<keyof typeof PERIOD_DAYS> = ['7d', '30d', '90d', '12m'];
  for (const period of periods) {
    const days = (today - periodStart(period, NOW).getTime()) / 86_400_000 + 1;
    assert.equal(days, PERIOD_DAYS[period], `${period} spanned ${days} days`);
  }
});

test('periodStart snaps to UTC midnight and walks whole days across a DST-style shift', () => {
  const start = periodStart('7d', new Date('2026-03-08T23:59:59.999Z'));
  assert.equal(start.toISOString(), '2026-03-02T00:00:00.000Z');
});

test('the comparison window sits immediately before the current one', () => {
  assert.equal(
    periodStart('7d', NOW).toISOString(),
    '2026-06-09T00:00:00.000Z',
  );
  assert.equal(
    previousPeriodStart('7d', NOW).toISOString(),
    '2026-06-02T00:00:00.000Z',
  );
  assert.equal(
    periodStart('12m', NOW).toISOString(),
    '2025-06-16T00:00:00.000Z',
  );
});

test('trendPercent reports direction and never divides by zero', () => {
  assert.equal(trendPercent(150, 100), 50);
  assert.equal(trendPercent(50, 100), -50);
  assert.equal(trendPercent(0, 100), -100);
  assert.equal(
    trendPercent(40, 0),
    100,
    'a zero baseline reads as 100%, not Infinity',
  );
  assert.equal(
    trendPercent(-40, 0),
    -100,
    'a loss from zero must report negative growth',
  );
  assert.equal(trendPercent(0, 0), 0);
  assert.equal(
    trendPercent(50, -100),
    150,
    'a negative baseline uses its magnitude',
  );
});

/* ------------------------------------------------- undated receipts (N-7) */

test('spentSince books undated spend instead of filtering it out', () => {
  const dialect = new PgDialect();
  const start = new Date('2026-05-17T00:00:00.000Z');
  const before = new Date('2026-06-16T00:00:00.000Z');

  const open = dialect.sqlToQuery(spentSince(start)).sql;
  assert.match(
    open,
    /coalesce\("receipts"\."receipt_date", \("receipts"\."created_at" at time zone 'UTC'\)::date\) >= \$1::date/,
    `unexpected window predicate: ${open}`,
  );
  assert.doesNotMatch(
    open,
    /is not null/i,
    'a null date must never be filtered out again',
  );

  const bounded = dialect.sqlToQuery(spentSince(start, before)).sql;
  assert.match(bounded, />= \$1::date and .+ < \$2::date/);
  assert.equal(dialect.sqlToQuery(spentSince(start, before)).params.length, 2);
  assert.deepEqual(
    dialect.sqlToQuery(spentSince(start, before)).params,
    [start.toISOString(), before.toISOString()],
    'the window bounds are bound as ISO strings, not Date objects',
  );
  assert.match(
    dialect.sqlToQuery(receiptSpendDay).sql,
    /coalesce\("receipts"\."receipt_date"/,
  );
});

test('expenses count `verified` receipts, and only them', () => {
  // N-28 flipped the dashboard filter from `completed` to `verified`. A typo
  // here throws nothing and fails nothing — it just reports zeros everyone
  // believes. Pin the predicate itself so the shape has to be right.
  const dialect = new PgDialect();
  const query = dialect.sqlToQuery(countedAsSpend);
  assert.match(query.sql, /"receipts"\."status" = \$\d/);
  assert.deepEqual(query.params, ['verified']);
});

test('a cancelled order never counts as a sale', () => {
  // N-105 keeps a cancelled order's row so its invoice number stays auditable.
  // Nothing throws when this predicate drifts — revenue just goes on counting
  // orders the shop voided — so pin the predicate itself, like `countedAsSpend`.
  const dialect = new PgDialect();
  const query = dialect.sqlToQuery(countedAsSale);
  assert.match(query.sql, /"orders"\."status" <> \$\d/);
  assert.deepEqual(query.params, ['cancelled']);
});

test('the undated counters only see receipts that move money', () => {
  // A verified receipt with a null or 0.00 total sits inside `expenses`
  // contributing nothing. Counting it reports undated spend that does not
  // exist: `count: 1, amount: 0` on a shop whose only undated row was empty.
  const dialect = new PgDialect();

  const count = dialect.sqlToQuery(expenseTotalsFields.undatedCount);
  assert.match(
    count.sql,
    /receipt_date" is null and coalesce\("receipts"\."total_amount",0\) <> 0/,
  );

  const amount = dialect.sqlToQuery(expenseTotalsFields.undatedAmount);
  assert.match(
    amount.sql,
    /receipt_date" is null and coalesce\("receipts"\."total_amount",0\) <> 0/,
    'the amount must filter the same rows as the count, or the pair disagrees',
  );
});

test('dashboard: undated spend still reduces profit and is counted', async () => {
  const h = await harness({
    'select:orders': [
      // current window totals, comparison window totals, per-order profit sample, graph series
      [
        {
          revenue: '500.00',
          cost: '200.00',
          delivery: '20.00',
          count: 1,
          orderProfit: '280.00',
        },
      ],
      [{ revenue: '0', orderProfit: '0.00' }],
      [{ netProfit: '280.00' }],
      [{ day: '2026-06-10', revenue: '500.00', orderProfit: '280.00' }],
    ],
    // 100 dated + 250 undated, all verified, all inside the window.
    'select:receipts': [
      [{ expenses: '350.00', undatedCount: 1, undatedAmount: '250.00' }],
      [{ expenses: '0', undatedCount: 0, undatedAmount: '0' }],
      [
        { day: '2026-06-10', total: '100.00' },
        { day: '2026-06-12', total: '250.00' },
      ],
    ],
  });

  try {
    const { status, body } = await h.dashboard();
    assert.equal(status, 200);

    assert.equal(
      body.summary.expenses,
      350,
      'the undated receipt is inside the total',
    );
    assert.equal(
      body.summary.netProfit,
      -70,
      'and it still reduces net profit',
    );
    assert.deepEqual(
      body.summary.undatedExpenses,
      { count: 1, amount: 250 },
      'and the dashboard can say how much of the total had no date',
    );

    assert.deepEqual(body.graph, [
      { date: '2026-06-10', revenue: 500, expenses: 100, netProfit: 180 },
      // The upload day of the undated receipt, a day with no sales at all.
      { date: '2026-06-12', revenue: 0, expenses: 250, netProfit: -250 },
    ]);
    assert.equal(
      body.graph.reduce((sum, day) => sum + day.expenses, 0),
      body.summary.expenses,
      'the series accounts for exactly the reported expenses',
    );
  } finally {
    await h.close();
  }
});

test('dashboard: a missing undated counter reads as zero rather than undefined', async () => {
  const h = await harness({
    'select:receipts': [
      [{ expenses: '45.00' }],
      [{ expenses: '30.00' }],
      [{ day: '2026-06-10', total: '45.00' }],
    ],
  });

  try {
    const { body } = await h.dashboard();
    assert.deepEqual(body.summary.undatedExpenses, { count: 0, amount: 0 });
  } finally {
    await h.close();
  }
});

test('dashboard: only days with money in them become graph points', async () => {
  const h = await harness({
    'select:orders': [
      // current window totals, comparison window totals, per-order profit sample
      [
        {
          revenue: '150.00',
          cost: '50.00',
          delivery: '0',
          count: 2,
          orderProfit: '100.00',
        },
      ],
      [{ revenue: '0', orderProfit: '0.00' }],
      [{ netProfit: '100.00' }, { netProfit: '0.00' }],
      // graph series: a green day, a break-even day, a red day
      [
        { day: '2026-06-10', revenue: '100.00', orderProfit: '100.00' },
        { day: '2026-06-13', revenue: '50.00', orderProfit: '0.00' },
        { day: '2026-06-14', revenue: '0', orderProfit: '-30.00' },
      ],
    ],
    'select:receipts': [
      [{ expenses: '25.00', undatedCount: 0, undatedAmount: '0' }],
      [{ expenses: '0', undatedCount: 0, undatedAmount: '0' }],
      // 06-11 is the upload day of a zero-total undated receipt: spend 0.
      // 06-10 carries real spend on top of the sales.
      [
        { day: '2026-06-11', total: '0' },
        { day: '2026-06-10', total: '25.00' },
      ],
    ],
  });

  try {
    const { status, body } = await h.dashboard();
    assert.equal(status, 200);

    assert.deepEqual(
      body.graph,
      [
        { date: '2026-06-10', revenue: 100, expenses: 25, netProfit: 75 },
        // A loss is money moving: it stays, red as it is.
        { date: '2026-06-14', revenue: 0, expenses: 0, netProfit: -30 },
      ],
      'the zero-total receipt day and the break-even day are not points',
    );
    assert.ok(
      !body.graph.some((day) => day.date === '2026-06-11'),
      'a moneyless day never appears in the graph',
    );
    assert.ok(
      !body.graph.some((day) => day.netProfit === 0),
      'a day that totals 0.00 is dropped even when orders existed',
    );
  } finally {
    await h.close();
  }
});

/* ---------------------------------------------------------------- dashboard */

test('dashboard: totals, trends, graph, top item, order stats and low stock', async () => {
  const h = await harness({
    'select:orders': [
      // current window
      [
        {
          revenue: '300.00',
          cost: '120.00',
          delivery: '20.00',
          count: 3,
          orderProfit: '160.00',
        },
      ],
      // comparison window
      [{ revenue: '200.00', orderProfit: '100.00' }],
      // per-order profit sample
      [{ netProfit: '40.00' }, { netProfit: '60.00' }, { netProfit: '50.00' }],
      // daily graph series
      [
        { day: '2026-06-10', revenue: '150.00', orderProfit: '80.00' },
        { day: '2026-06-14', revenue: '150.00', orderProfit: '80.00' },
      ],
    ],
    'select:receipts': [
      [{ expenses: '45.00' }],
      [{ expenses: '30.00' }],
      [
        { day: '2026-06-10', total: '25.00' },
        { day: '2026-06-12', total: '20.00' },
      ],
    ],
    'select:orderItems': [
      [
        {
          recipeId: 'rec-1',
          name: 'Focaccia',
          imageUrl: null,
          unitsSold: '6.000',
          revenue: '144.00',
          profit: '72.00',
        },
      ],
    ],
    'select:inventoryItems': [
      [
        {
          id: 'inv-1',
          name: 'Flour',
          unit: 'kg',
          currentQuantity: '2.000',
          reorderLevel: '5.000',
        },
      ],
    ],
  });

  try {
    const { status, body } = await h.dashboard();
    assert.equal(status, 200);

    assert.equal(body.period, '30d', 'a missing period defaults to 30d');
    assert.deepEqual(body.range, {
      from: '2026-05-17T00:00:00.000Z',
      to: '2026-06-15T12:34:56.000Z',
    });

    assert.deepEqual(body.summary, {
      revenue: 300,
      expenses: 45,
      deliveryFees: 20,
      productionCost: 120,
      netProfit: 115,
      orderCount: 3,
      profitMarginPercent: 38.3,
      undatedExpenses: { count: 0, amount: 0 },
    });

    assert.deepEqual(body.trend, {
      revenuePercent: 50,
      profitPercent: 64.3,
      expensesPercent: 50,
    });

    assert.deepEqual(body.graph, [
      { date: '2026-06-10', revenue: 150, expenses: 25, netProfit: 55 },
      // 2026-06-12 has spend but no sales: it still moves net profit, so it is
      // still a point on the graph rather than a hole in the series.
      { date: '2026-06-12', revenue: 0, expenses: 20, netProfit: -20 },
      { date: '2026-06-14', revenue: 150, expenses: 0, netProfit: 80 },
    ]);

    assert.deepEqual(body.topItem, {
      recipeId: 'rec-1',
      name: 'Focaccia',
      imageUrl: null,
      unitsSold: 6,
      revenue: 144,
      netProfit: 72,
    });

    assert.deepEqual(body.orderProfitability, {
      average: 50,
      median: 50,
      sampleSize: 3,
    });

    assert.deepEqual(body.lowStock, [
      {
        id: 'inv-1',
        name: 'Flour',
        unit: 'kg',
        currentQuantity: 2,
        reorderLevel: 5,
      },
    ]);
  } finally {
    await h.close();
  }
});

test('dashboard: a shop with no activity reports zeroes, not nulls', async () => {
  const h = await harness();

  try {
    const { status, body } = await h.dashboard();

    assert.equal(status, 200);
    assert.deepEqual(body.summary, {
      revenue: 0,
      expenses: 0,
      deliveryFees: 0,
      productionCost: 0,
      netProfit: 0,
      orderCount: 0,
      profitMarginPercent: 0,
      undatedExpenses: { count: 0, amount: 0 },
    });
    assert.deepEqual(body.trend, {
      revenuePercent: 0,
      profitPercent: 0,
      expensesPercent: 0,
    });
    assert.deepEqual(body.graph, []);
    assert.deepEqual(body.orderProfitability, {
      average: 0,
      median: 0,
      sampleSize: 0,
    });
    assert.equal(body.topItem, null, 'no sales means no top item, not a crash');
    assert.deepEqual(body.lowStock, []);
  } finally {
    await h.close();
  }
});

test('dashboard: the top item is read through the order line, not gated on the recipe', async () => {
  const h = await harness();

  try {
    const { status } = await h.dashboard();
    assert.equal(status, 200);

    const topItemRead = h.db.calls.find(
      (call) => call.op === 'select' && call.table === 'orderItems',
    );
    assert.ok(topItemRead, 'the dashboard asks for a top item');
    // The optional recipe join supplies the image.
    assert.deepEqual(topItemRead.joins, ['leftJoin', 'innerJoin']);
  } finally {
    await h.close();
  }
});

test('dashboard: a loss reports a negative margin instead of clamping at zero', async () => {
  const h = await harness({
    'select:orders': [
      [
        {
          revenue: '100.00',
          cost: '200.00',
          delivery: '10.00',
          count: 2,
          orderProfit: '-110.00',
        },
      ],
    ],
    'select:receipts': [[{ expenses: '15.00' }]],
  });

  try {
    const { body } = await h.dashboard();
    assert.equal(body.summary.netProfit, -125);
    assert.equal(body.summary.profitMarginPercent, -125);
    assert.equal(
      body.trend.profitPercent,
      -100,
      'a loss from zero reports negative growth',
    );
  } finally {
    await h.close();
  }
});

test('dashboard: order stats summarise an even and an odd sample', async () => {
  const even = await harness({
    'select:orders': [
      [
        {
          revenue: '0',
          cost: '0',
          delivery: '0',
          count: 2,
          orderProfit: '0.00',
        },
      ],
      [{ revenue: '0', orderProfit: '0.00' }],
      [{ netProfit: '10.00' }, { netProfit: '31.00' }],
    ],
  });
  const odd = await harness({
    'select:orders': [
      [
        {
          revenue: '0',
          cost: '0',
          delivery: '0',
          count: 3,
          orderProfit: '0.00',
        },
      ],
      [{ revenue: '0', orderProfit: '0.00' }],
      [{ netProfit: '10.00' }, { netProfit: '20.00' }, { netProfit: '30.00' }],
    ],
  });

  try {
    assert.deepEqual((await even.dashboard()).body.orderProfitability, {
      average: 20.5,
      median: 20.5,
      sampleSize: 2,
    });
    assert.deepEqual((await odd.dashboard()).body.orderProfitability, {
      average: 20,
      median: 20,
      sampleSize: 3,
    });
  } finally {
    await even.close();
    await odd.close();
  }
});

test('dashboard: pins the dashboard query count', async () => {
  const h = await harness();

  try {
    await h.dashboard();
    assert.deepEqual(h.db.callSequence(), [
      'select:orders',
      'select:receipts',
      'select:orders',
      'select:receipts',
      'select:orderItems',
      'select:orders',
      'select:inventoryItems',
      'select:orders',
      'select:receipts',
    ]);
  } finally {
    await h.close();
  }
});

test('dashboard: a rejected window is a 400 envelope and runs no query', async () => {
  const h = await harness();

  try {
    for (const period of ['1y', '7', '', '7D', '30d;drop']) {
      const { status, body } = await h.get(
        `/api/v1/analytics/dashboard?period=${encodeURIComponent(period)}`,
      );
      assert.equal(
        status,
        400,
        `period=${period} should be rejected: ${JSON.stringify(body)}`,
      );
      assert.equal(analyticsError.parse(body).error.code, 'VALIDATION_ERROR');
    }
    assert.deepEqual(
      h.db.calls,
      [],
      'a rejected request must not touch the database',
    );
  } finally {
    await h.close();
  }
});

test('dashboard: every supported window is accepted', async () => {
  for (const period of ['7d', '30d', '90d', '12m'] as const) {
    const h = await harness();
    try {
      const { status, body } = await h.dashboard(
        `/api/v1/analytics/dashboard?period=${period}`,
      );
      assert.equal(status, 200);
      assert.equal(body.period, period);
    } finally {
      await h.close();
    }
  }
});

/* ----------------------------------------------------------- recent orders */

test('recent-orders: each row carries its own net profit', async () => {
  const h = await harness({
    'select:orders': [
      [
        orderRow({
          id: 'order-1',
          totalAmount: '120.00',
          deliveryFee: '10.00',
          totalCost: '50.00',
          profitSnapshot: '60.00',
        }),
        orderRow({
          id: 'order-2',
          totalAmount: '40.00',
          deliveryFee: '5.00',
          totalCost: '60.00',
          profitSnapshot: '-25.00',
        }),
      ],
    ],
  });

  try {
    const { status, body } = await h.get('/api/v1/analytics/recent-orders');

    assert.equal(status, 200);
    assert.deepEqual(
      recentOrdersResponse.parse(body).orders.map((order) => ({
        id: order.id,
        netProfit: order.netProfit,
      })),
      [
        { id: 'order-1', netProfit: 60 },
        { id: 'order-2', netProfit: -25 },
      ],
    );
    assert.equal(
      requireTestValue(recentOrdersResponse.parse(body).orders[0]).totalAmount,
      '120.00',
      'the stored columns are passed through',
    );
    assert.equal(
      h.db.onlyCallTo('select', 'orders').limit,
      5,
      'the default limit is 5',
    );
  } finally {
    await h.close();
  }
});

test('recent-orders: the limit is coerced, bounded and validated', async () => {
  const h = await harness();

  try {
    await h.get('/api/v1/analytics/recent-orders?limit=3');
    assert.equal(h.db.onlyCallTo('select', 'orders').limit, 3);

    const tooMany = await h.get('/api/v1/analytics/recent-orders?limit=21');
    assert.equal(tooMany.status, 400);
    assert.equal(
      analyticsError.parse(tooMany.body).error.code,
      'VALIDATION_ERROR',
    );

    const tooFew = await h.get('/api/v1/analytics/recent-orders?limit=0');
    assert.equal(tooFew.status, 400);

    const notANumber = await h.get(
      '/api/v1/analytics/recent-orders?limit=lots',
    );
    assert.equal(notANumber.status, 400);
  } finally {
    await h.close();
  }
});

/* -------------------------------------------------------- inventory value */

test('inventory-value: reports the stock value and how many items back it', async () => {
  const h = await harness({
    'select:inventoryItems': [[{ value: '1234.50', units: 12 }]],
  });

  try {
    const { status, body } = await h.get('/api/v1/analytics/inventory-value');
    assert.equal(status, 200);
    assert.deepEqual(body, { inventoryValue: 1234.5, trackedItems: 12 });
  } finally {
    await h.close();
  }
});

test('inventory-value: an empty catalog reports zero, not undefined', async () => {
  const h = await harness();

  try {
    const { body } = await h.get('/api/v1/analytics/inventory-value');
    assert.deepEqual(body, { inventoryValue: 0, trackedItems: 0 });
  } finally {
    await h.close();
  }
});

/* ------------------------------------------------------------------- guards */

test('analytics reads the shop from the resolved context', async () => {
  const h = await harness();

  try {
    assert.equal(SHOP_ID.length, 36);
    await h.dashboard();
    assert.equal(h.db.callsTo('select', 'orders').length, 4);
  } finally {
    await h.close();
  }
});

test('only Owner receives financial dashboard data while staff can read low stock and recent orders', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const foreignShopId = randomUUID();
  const userId = randomUUID();
  const orderId = randomUUID();
  const recipeId = randomUUID();
  const stockId = randomUUID();
  const shop = { ...TEST_SHOP, id: shopId, slug: shopId };
  const [owner, admin, member] = await Promise.all([
    buildSyncApplication(database, shop, userId, 'owner'),
    buildSyncApplication(database, shop, userId, 'admin'),
    buildSyncApplication(database, shop, userId, 'member'),
  ]);
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  const get = async (client: typeof owner, resource: string) => {
    const response = await client.inject({
      method: 'GET',
      url: `/api/v1/analytics/${resource}`,
      headers,
    });
    const payload: unknown = response.json();
    return { ...response, payload };
  };
  try {
    await database.insert(schema.users).values({
      id: userId,
      email: `${userId}@example.test`,
      passwordHash: 'fixture',
    });
    await database.insert(schema.shops).values([
      shop,
      {
        countryCode: 'ES',
        id: foreignShopId,
        name: 'Foreign shop',
        slug: foreignShopId,
      },
    ]);
    const order = {
      status: 'processing' as const,
      orderNumber: 1,
      orderDate: new Date(),
      totalAmount: '200.00',
      totalCost: '80.00',
      deliveryFee: '10.00',
      appliedProfitMargin: '35.00',
      profitSnapshot: '110.00',
    };
    await database.insert(schema.orders).values([
      { ...order, id: orderId, shopId, customerName: 'Customer' },
      { ...order, shopId: foreignShopId, customerName: 'Foreign customer' },
    ]);
    await database
      .insert(schema.recipes)
      .values({ id: recipeId, shopId, name: 'Cake' });
    await database.insert(schema.orderItems).values({
      orderId,
      shopId,
      recipeId,
      recipeName: 'Cake',
      quantity: '2',
      unitPrice: '95.00',
      unitCost: '40.00',
      costComplete: true,
    });
    const stock = {
      unit: 'g' as const,
      baseUnit: 'g',
      baseUnitAmount: '1',
      baseUnitCost: '7.00',
      currentQuantity: '2',
      reorderLevel: '4',
      averageUnitCost: '7.00',
    };
    await database.insert(schema.inventoryItems).values([
      {
        ...stock,
        id: stockId,
        shopId,
        name: 'Flour',
        rawMaterialName: 'Flour',
      },
      {
        ...stock,
        shopId: foreignShopId,
        name: 'Foreign flour',
        rawMaterialName: 'Foreign flour',
      },
    ]);

    for (const resource of [
      'dashboard?period=7d',
      'dashboard?period=12m',
      'inventory-value',
    ]) {
      for (const client of [admin, member]) {
        const response = await get(client, resource);
        assert.equal(response.statusCode, 403, response.body);
        const error = analyticsError.loose().parse(response.payload);
        assert.equal(error.error.code, 'FORBIDDEN');
        assert.deepEqual(Object.keys(error), ['error']);
      }
    }
    for (const client of [owner, admin, member]) {
      const response = await get(client, 'low-stock');
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.payload, {
        lowStock: [
          {
            id: stockId,
            name: 'Flour',
            unit: 'g',
            currentQuantity: 2,
            reorderLevel: 4,
          },
        ],
      });
    }
    for (const client of [admin, member]) {
      const recent = await get(client, 'recent-orders?limit=1');
      assert.equal(recent.statusCode, 200, recent.body);
      assert.doesNotMatch(
        recent.body,
        /"(?:netProfit|totalCost|appliedProfitMargin|profitMarginPercent|revenue|expenses|trend|graph|topItem|orderProfitability|inventoryValue)"\s*:/,
      );
      const { orders } = redactedRecentOrders.parse(recent.payload);
      const order = requireTestValue(orders[0]);
      assert.equal(order.id, orderId);
      assert.equal(order.totalAmount, '200.00');
    }
    const dashboard = await get(owner, 'dashboard?period=7d');
    assert.equal(dashboard.statusCode, 200, dashboard.body);
    assert.equal(dashboard.headers['cache-control'], 'no-store');
    const financials = dashboardFinancials.parse(dashboard.payload);
    assert.equal(financials.summary.revenue, 200);
    assert.equal(financials.summary.netProfit, 110);
    assert.equal(requireTestValue(financials.graph[0]).netProfit, 110);
    assert.equal(financials.topItem.name, 'Cake');
    assert.equal(financials.topItem.netProfit, 110);
    assert.equal(financials.orderProfitability.median, 110);
    const recent = await get(owner, 'recent-orders');
    const { orders } = recentOrdersResponse.parse(recent.payload);
    assert.equal(requireTestValue(orders[0]).netProfit, 110);
    assert.deepEqual((await get(owner, 'inventory-value')).payload, {
      inventoryValue: 14,
      trackedItems: 1,
    });
  } finally {
    await Promise.all([owner.close(), admin.close(), member.close()]);
    await connection`DELETE FROM order_items WHERE order_id = ${orderId}`;
    await connection`DELETE FROM shops WHERE id IN (${shopId}, ${foreignShopId})`;
    await connection`DELETE FROM users WHERE id = ${userId}`;
    await connection.end();
  }
});
