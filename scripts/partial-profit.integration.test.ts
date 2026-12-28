import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { z } from 'zod';
import type { UpdateOrderInput } from '../src/modules/orders/contracts.js';
import { requireTestValue } from './support/requireTestValue.js';
import type { buildSyncApplication } from './support/syncApp.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const profitOrder = z.looseObject({
  id: z.string(),
  items: z.array(
    z.looseObject({
      id: z.string(),
      recipeId: z.string().nullable(),
      quantity: z.string(),
    }),
  ),
});
const profitOrderSnapshot = z.object({
  order: profitOrder,
  syncVersion: z.number(),
});
const profitOrderList = z.object({
  orders: z.array(z.looseObject({ id: z.string() })),
});

async function orderSnapshot(
  app: Awaited<ReturnType<typeof buildSyncApplication>>,
  headers: Record<string, string>,
  id: string,
) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/orders/${id}`,
    headers: { ...headers, 'x-sync-snapshot': 'true' },
  });
  assert.equal(response.statusCode, 200, response.body);
  return profitOrderSnapshot.parse(response.json());
}

async function editOrder(
  app: Awaited<ReturnType<typeof buildSyncApplication>>,
  headers: Record<string, string>,
  snapshot: { order: { id: string }; syncVersion: number },
  payload: Pick<UpdateOrderInput, 'items' | 'customerName'> & {
    deliveryFee: string;
  },
) {
  const response = await app.inject({
    method: 'PATCH',
    url: `/api/v1/orders/${snapshot.order.id}`,
    payload,
    headers: {
      ...headers,
      'x-sync-id': randomUUID(),
      'x-sync-base-version': String(snapshot.syncVersion),
      'x-sync-version': String(snapshot.syncVersion + 100),
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  return profitOrderSnapshot.parse(response.json());
}

after(async () => {
  if (!skipWithoutDisposableDatabase) {
    const { sql } = await import('../src/db/client.js');
    await sql.end({ timeout: 5 });
  }
});

test('mixed profit is frozen across create, reads, sync, analytics and later recipe changes', {
  skip: skipWithoutDisposableDatabase,
  timeout: 60_000,
}, async () => {
  const [
    { db },
    { sql },
    { buildSyncApplication },
    { AnalyticsPersistence, trendPercent },
  ] = await Promise.all([
    import('../src/db/client.js'),
    import('drizzle-orm'),
    import('./support/syncApp.js'),
    import('../src/modules/analytics/analytics.persistence.js'),
  ]);
  const shopId = randomUUID(),
    userId = randomUUID(),
    completeId = randomUUID();
  const partialId = randomUUID(),
    zeroId = randomUUID(),
    inventoryId = randomUUID();
  await db.execute(
    sql`INSERT INTO users(id,email) VALUES (${userId}::uuid,${`${userId}@example.test`})`,
  );
  await db.execute(sql`INSERT INTO shops(country_code, id,name,slug,target_profit_margin,hourly_labor_cost)
    VALUES ('ES', ${shopId}::uuid,'Profit fixture',${shopId},30,1)`);
  const shop = {
    id: shopId,
    name: 'Profit fixture',
    slug: shopId,
    currency: 'USD',
    timezone: 'UTC',
    countryCode: 'ES',
    storeAddress: null,
    targetProfitMargin: '30',
    hourlyLaborCost: '1',
    deliveryBaseFee: '0',
  };
  const app = await buildSyncApplication(db, shop, userId);
  const member = await buildSyncApplication(db, shop, userId, 'member');
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  try {
    await db.execute(sql`INSERT INTO inventory_items(id,shop_id,name,raw_material_name,unit,base_unit,base_unit_amount,base_unit_cost,base_unit_average_cost)
      VALUES (${inventoryId}::uuid,${shopId}::uuid,'Flour','Flour','each','each',1,1.2345,1.2345)`);
    await db.execute(sql`INSERT INTO recipes(id,shop_id,name,status,yield_quantity,prep_time_minutes,target_margin_pct) VALUES
      (${completeId}::uuid,${shopId}::uuid,'Complete','verified',1,0,62),
      (${partialId}::uuid,${shopId}::uuid,'Partial','verified',3,60,null),
      (${zeroId}::uuid,${shopId}::uuid,'Zero','verified',1,0,null)`);
    await db.execute(sql`INSERT INTO recipe_ingredients(shop_id,recipe_id,inventory_item_id,extracted_name,raw_material_name,quantity,raw_src_unit,base_unit,base_unit_amount) VALUES
      (${shopId}::uuid,${completeId}::uuid,${inventoryId}::uuid,'Flour','Flour',1,'each','each',1),
      (${shopId}::uuid,${partialId}::uuid,null,'Unknown','Unknown',1,'each','each',1),
      (${shopId}::uuid,${zeroId}::uuid,null,'Unknown','Unknown',1,'each','each',1)`);
    const ids: string[] = [];
    for (const sync of [false, true]) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/orders',
        headers: {
          ...headers,
          ...(sync
            ? {
                'x-sync-id': randomUUID(),
                'x-sync-version': String(Date.now()),
              }
            : {}),
        },
        payload: {
          customerName: 'Ada',
          destinationAddress: 'Main St',
          orderDate: '2026-11-19T12:00:00Z',
          deliveryDate: '2026-11-20',
          deliveryFee: '1.00',
          items: [
            { recipeId: completeId, quantity: 3, expectedUnitPrice: '2.00' },
            { recipeId: partialId, quantity: 4, expectedUnitPrice: '0.33' },
            { recipeId: zeroId, quantity: 1, expectedUnitPrice: '0.00' },
          ],
        },
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(
        readTestResponseField(created.json(), 'totals', 'netProfit'),
        2.3,
      );
      const id = z
        .string()
        .parse(readTestResponseField(created.json(), 'order', 'id'));
      ids.push(id);
      const [stored] = await db.execute(
        sql`SELECT profit_snapshot,total_amount,total_cost FROM orders WHERE id=${id}::uuid`,
      );
      assert.deepEqual(stored, {
        profit_snapshot: '2.30',
        total_amount: '8.32',
        total_cost: '5.04',
      });
      for (const snapshot of [false, true]) {
        const detail = await app.inject({
          method: 'GET',
          url: `/api/v1/orders/${id}`,
          headers: {
            ...headers,
            ...(snapshot ? { 'x-sync-snapshot': 'true' } : {}),
          },
        });
        assert.equal(detail.statusCode, 200, detail.body);
        const order = profitOrder.parse(
          readTestResponseField(detail.json(), 'order'),
        );
        assert.equal(
          readTestResponseField(detail.json(), 'order', 'netProfit'),
          2.3,
        );
        assert.equal(
          readTestResponseField(detail.json(), 'order', 'deliveryFee'),
          '1.00',
        );
        assert.equal(
          requireTestValue(
            order.items.find((item) => item.recipeId === partialId),
          ).costComplete,
          false,
        );
        assert.equal(
          'profitSnapshot' in order,
          false,
          'internal precision snapshot is not an API field',
        );
      }
    }

    const priorId = randomUUID();
    await db.execute(sql`INSERT INTO orders(id,shop_id,order_number,order_date,delivery_date,total_amount,total_cost,delivery_fee,profit_snapshot)
      VALUES (${priorId}::uuid,${shopId}::uuid,3,'2026-10-10T12:00:00Z','2026-10-11',6.99,4.70,0,2.30)`);
    const before = await db.execute(
      sql`SELECT to_jsonb(orders) AS row FROM orders WHERE shop_id=${shopId}::uuid ORDER BY order_number`,
    );
    const analytics = new AnalyticsPersistence({
      db,
      now: () => new Date('2026-11-19T15:00:00Z'),
    });
    const summary = await analytics.dashboard(shopId, '30d');
    assert.equal(summary.summary.revenue, 16.64);
    assert.equal(summary.summary.productionCost, 10.08);
    assert.equal(summary.summary.deliveryFees, 2);
    assert.equal(summary.summary.netProfit, 4.6);
    assert.equal(summary.trend.profitPercent, trendPercent(4.6, 2.3));
    assert.deepEqual(summary.orderProfitability, {
      average: 2.3,
      median: 2.3,
      sampleSize: 2,
    });
    assert.equal(
      summary.graph.find((day) => day.date === '2026-11-19')?.netProfit,
      4.6,
    );
    const topItem = requireTestValue(summary.topItem);
    assert.equal(topItem.recipeId, partialId);
    assert.equal(topItem.name, 'Partial');
    assert.equal(topItem.netProfit, 0);
    const recent = await analytics.recent(shopId, 10);
    for (const order of recent.orders.filter((order) => ids.includes(order.id)))
      assert.equal(order.netProfit, 2.3);
    await db.execute(
      sql`UPDATE recipes SET name=name||' changed',is_active=false,status='unverified' WHERE shop_id=${shopId}::uuid`,
    );
    await db.execute(
      sql`UPDATE inventory_items SET base_unit_average_cost=99 WHERE id=${inventoryId}::uuid`,
    );
    assert.deepEqual(
      await analytics.dashboard(shopId, '30d'),
      summary,
      'current recipe prices/status cannot rewrite saved accounting',
    );
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/orders?limit=100',
      headers,
    });
    assert.equal(list.statusCode, 200, list.body);
    for (const order of profitOrderList
      .parse(list.json())
      .orders.filter((order) => ids.includes(order.id)))
      assert.equal(order.netProfit, 2.3);
    assert.deepEqual(
      await db.execute(
        sql`SELECT to_jsonb(orders) AS row FROM orders WHERE shop_id=${shopId}::uuid ORDER BY order_number`,
      ),
      before,
    );

    const id = requireTestValue(ids[0]);
    const snapshot = await orderSnapshot(app, headers, id);
    assert.equal(
      requireTestValue(
        snapshot.order.items.find((line) => line.recipeId === partialId),
      ).name,
      'Partial',
    );
    const staffList = await member.inject({
      method: 'GET',
      url: '/api/v1/orders?limit=100',
      headers,
    });
    assert.equal(staffList.statusCode, 200, staffList.body);
    const staffSnapshot = await orderSnapshot(member, headers, id);
    const staffOrder = profitOrderList
      .parse(staffList.json())
      .orders.find((order) => order.id === id);
    assert.ok(staffOrder);
    for (const order of [staffOrder, staffSnapshot.order]) {
      assert.equal('netProfit' in order, false);
      assert.equal('totalCost' in order, false);
      assert.equal('profitSnapshot' in order, false);
    }
    const staffLine = requireTestValue(
      staffSnapshot.order.items.find((line) => line.recipeId === partialId),
    );
    assert.equal(staffLine.name, 'Partial');
    assert.equal(staffLine.costComplete, false);
    assert.equal('unitCost' in staffLine, false);
    const renamed = await editOrder(app, headers, snapshot, {
      customerName: 'Ada Lovelace',
      deliveryFee: '1.00',
      items: snapshot.order.items.map(
        (line: { id: string; quantity: string }) => ({
          lineId: line.id,
          quantity: Number(line.quantity),
        }),
      ),
    });
    assert.equal(renamed.order.netProfit, 2.3);
    assert.equal(
      requireTestValue(
        renamed.order.items.find((line) => line.recipeId === completeId),
      ).name,
      'Complete',
    );
    const [saved] = await db.execute(
      sql`SELECT profit_snapshot FROM orders WHERE id=${id}::uuid`,
    );
    assert.deepEqual(saved, { profit_snapshot: '2.30' });
  } finally {
    await member.close();
    await app.close();
    await db.execute(sql`DELETE FROM shops WHERE id=${shopId}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id=${userId}::uuid`);
  }
});

test('fully costed orders save profit on create and line edits and preserve it when only the fee changes', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const [{ db }, { sql }, { buildSyncApplication }] = await Promise.all([
    import('../src/db/client.js'),
    import('drizzle-orm'),
    import('./support/syncApp.js'),
  ]);
  const shopId = randomUUID(),
    userId = randomUUID(),
    recipeId = randomUUID(),
    inventoryId = randomUUID();
  const addedRecipeId = randomUUID();
  await db.execute(
    sql`INSERT INTO users(id,email) VALUES (${userId}::uuid,${`${userId}@example.test`})`,
  );
  await db.execute(
    sql`INSERT INTO shops(country_code, id,name,slug) VALUES ('ES', ${shopId}::uuid,'Complete profit fixture',${shopId})`,
  );
  const app = await buildSyncApplication(
    db,
    {
      id: shopId,
      name: 'Complete profit fixture',
      slug: shopId,
      currency: 'USD',
      countryCode: 'ES',
      timezone: 'UTC',
      storeAddress: null,
      targetProfitMargin: '0',
      hourlyLaborCost: '0',
      deliveryBaseFee: '0',
    },
    userId,
  );
  const headers = {
    cookie: '__Host-neuton-session=test-session',
    'x-shop-id': shopId,
  };
  try {
    await db.execute(sql`INSERT INTO inventory_items(id,shop_id,name,raw_material_name,unit,base_unit,base_unit_amount,base_unit_cost,base_unit_average_cost)
      VALUES (${inventoryId}::uuid,${shopId}::uuid,'Flour','Flour','each','each',1,60,60.004)`);
    await db.execute(sql`INSERT INTO recipes(id,shop_id,name,status,yield_quantity,prep_time_minutes,target_margin_pct) VALUES
      (${recipeId}::uuid,${shopId}::uuid,'Complete','verified',1,0,66.67),
      (${addedRecipeId}::uuid,${shopId}::uuid,'Added','verified',1,0,25)`);
    await db.execute(sql`INSERT INTO recipe_ingredients(shop_id,recipe_id,inventory_item_id,extracted_name,raw_material_name,quantity,raw_src_unit,base_unit,base_unit_amount) VALUES
      (${shopId}::uuid,${recipeId}::uuid,${inventoryId}::uuid,'Flour','Flour',1,'each','each',1),
      (${shopId}::uuid,${addedRecipeId}::uuid,${inventoryId}::uuid,'Flour','Flour',1,'each','each',1)`);
    const cases = [
      {
        margin: 66.66,
        quantity: 1,
        expectedUnitPrice: '100.00',
        total: '105.00',
        cost: '60.00',
        profit: '40.00',
      },
      {
        margin: 0,
        quantity: 1,
        expectedUnitPrice: '60.00',
        total: '65.00',
        cost: '60.00',
        profit: '0.00',
      },
      // Three units sell at the reviewed cent price and cost 180.012 before rounding.
      {
        margin: 0,
        quantity: 3,
        expectedUnitPrice: '60.00',
        total: '185.00',
        cost: '180.01',
        profit: '-0.01',
      },
    ];
    let reviewedOrderId: string | undefined;
    for (const {
      margin,
      quantity,
      expectedUnitPrice,
      total,
      cost,
      profit,
    } of cases) {
      await db.execute(
        sql`UPDATE recipes SET target_margin_pct=${margin} WHERE id=${recipeId}::uuid`,
      );
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/orders',
        headers,
        payload: {
          customerName: 'Ada',
          destinationAddress: 'Main St',
          orderDate: '2026-11-19T12:00:00Z',
          deliveryDate: '2026-11-20',
          deliveryFee: '5.00',
          items: [{ recipeId, quantity, expectedUnitPrice }],
        },
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(
        readTestResponseField(created.json(), 'totals', 'netProfit'),
        Number(profit),
      );
      const id = z
        .string()
        .parse(readTestResponseField(created.json(), 'order', 'id'));
      const [stored] = await db.execute(sql`
        SELECT profit_snapshot, total_amount, total_cost, delivery_fee, cost_complete
        FROM orders JOIN order_items ON order_items.order_id = orders.id WHERE orders.id = ${id}::uuid
      `);
      assert.deepEqual(stored, {
        profit_snapshot: profit,
        total_amount: total,
        total_cost: cost,
        delivery_fee: '5.00',
        cost_complete: true,
      });
      const snapshot = await orderSnapshot(app, headers, id);
      assert.equal(snapshot.order.netProfit, Number(profit));
      reviewedOrderId ??= id;
    }

    assert.ok(reviewedOrderId);
    const snapshot = await orderSnapshot(app, headers, reviewedOrderId);
    const lineId: string = requireTestValue(snapshot.order.items[0]).id;
    const feeEdit = await editOrder(app, headers, snapshot, {
      deliveryFee: '8.00',
      items: [{ lineId, quantity: 1 }],
    });
    assert.equal(feeEdit.order.totalAmount, '108.00');
    assert.equal(feeEdit.order.netProfit, 40);
    const [savedFeeEdit] = await db.execute(sql`
      SELECT profit_snapshot, total_amount, total_cost, delivery_fee FROM orders WHERE id=${reviewedOrderId}::uuid
    `);
    assert.deepEqual(savedFeeEdit, {
      profit_snapshot: '40.00',
      total_amount: '108.00',
      total_cost: '60.00',
      delivery_fee: '8.00',
    });

    await db.execute(
      sql`UPDATE inventory_items SET base_unit_average_cost=80 WHERE id=${inventoryId}::uuid`,
    );
    const lineEdit = await editOrder(app, headers, feeEdit, {
      deliveryFee: '8.00',
      items: [
        { lineId, quantity: 2 },
        { recipeId: addedRecipeId, quantity: 1, expectedUnitPrice: '100.00' },
      ],
    });
    assert.equal(lineEdit.order.netProfit, 100);
    const addedLineId: string = requireTestValue(
      lineEdit.order.items.find((line) => line.recipeId === addedRecipeId),
    ).id;
    const savedLines = await db.execute(sql`
      SELECT profit_snapshot, total_amount, total_cost, quantity, unit_cost, unit_price, cost_complete
      FROM orders JOIN order_items ON order_items.order_id = orders.id
      WHERE orders.id=${reviewedOrderId}::uuid ORDER BY quantity DESC
    `);
    const lineEditHeader = {
      profit_snapshot: '100.00',
      total_amount: '308.00',
      total_cost: '200.00',
    };
    assert.deepEqual(
      [...savedLines],
      [
        {
          ...lineEditHeader,
          quantity: '2.000',
          unit_cost: '60.00',
          unit_price: '100.00',
          cost_complete: true,
        },
        {
          ...lineEditHeader,
          quantity: '1.000',
          unit_cost: '80.00',
          unit_price: '100.00',
          cost_complete: true,
        },
      ],
    );

    const removal = await editOrder(app, headers, lineEdit, {
      deliveryFee: '8.00',
      items: [{ lineId: addedLineId, quantity: 1 }],
    });
    assert.equal(removal.order.netProfit, 20);
    const savedRemoval = await db.execute(sql`
      SELECT profit_snapshot, total_amount, total_cost, order_items.id AS line_id
      FROM orders JOIN order_items ON order_items.order_id = orders.id WHERE orders.id=${reviewedOrderId}::uuid
    `);
    assert.deepEqual(
      [...savedRemoval],
      [
        {
          profit_snapshot: '20.00',
          total_amount: '108.00',
          total_cost: '80.00',
          line_id: addedLineId,
        },
      ],
    );
  } finally {
    await app.close();
    await db.execute(sql`DELETE FROM shops WHERE id=${shopId}::uuid`);
    await db.execute(sql`DELETE FROM users WHERE id=${userId}::uuid`);
  }
});
