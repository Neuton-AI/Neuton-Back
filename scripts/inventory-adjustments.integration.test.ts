import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/db/schema/index.js';
import { adjustInventory } from '../src/lib/inventoryAdjustments.js';
import { buildCatalogApp, SHOP_ID, USER_ID } from './support/catalogApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const databaseUrl = testDatabaseUrl;
test('stock batches rollback, serialize retries, reject payload reuse and foreign IDs', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const schema = `adjustments_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(databaseUrl), {
    max: 4,
    onnotice() {
      return undefined;
    },
    connection: { search_path: schema },
  });
  const first = randomUUID();
  const second = randomUUID();
  const other = randomUUID();
  const otherShop = randomUUID();
  const h = await buildCatalogApp();
  try {
    await connection.unsafe(`CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.inventory_items(id uuid PRIMARY KEY, shop_id uuid NOT NULL, current_quantity numeric NOT NULL CHECK(current_quantity <> 13), updated_at timestamptz DEFAULT now());
      CREATE TABLE ${schema}.inventory_adjustment_batches(shop_id uuid NOT NULL, id uuid NOT NULL, user_id uuid NOT NULL, request_hash text NOT NULL, response jsonb, PRIMARY KEY(shop_id,id));`);
    await connection`INSERT INTO inventory_items(id,shop_id,current_quantity) VALUES (${first},${SHOP_ID},10),(${second},${SHOP_ID},10),(${other},${otherShop},10)`;
    const database = drizzle(connection, { schema: tables });
    h.use({ db: database, deleteObject: () => Promise.resolve(undefined) });
    const send = (
      adjustments: { inventoryItemId: string; deltaQuantity: number }[],
      key: string = randomUUID(),
    ) =>
      h.app.inject({
        method: 'POST',
        url: '/api/v1/inventory/adjust',
        payload: { adjustments },
        headers: key ? { 'idempotency-key': key } : {},
      });
    const amounts = async () =>
      Object.fromEntries<number>(
        (
          await connection<{ id: string; current_quantity: string }[]>`
          SELECT id, current_quantity FROM inventory_items
        `
        ).map((row) => [row.id, Number(row.current_quantity)]),
      );
    const failed = await send(
      [
        { inventoryItemId: first, deltaQuantity: 2 },
        { inventoryItemId: second, deltaQuantity: 3 },
      ],
      randomUUID(),
    );
    assert.equal(failed.statusCode, 500, failed.body);
    assert.equal(
      (await amounts())[first],
      10,
      'a later failure must rollback the first delta',
    );
    assert.equal(
      (await connection`SELECT * FROM inventory_adjustment_batches`).length,
      0,
      'failed transaction cannot retain a retry receipt',
    );

    const key = randomUUID();
    const batch = [{ inventoryItemId: first, deltaQuantity: 2 }];
    const [a, b] = await Promise.all([send(batch, key), send(batch, key)]);
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.deepEqual(a.json(), b.json());
    assert.deepEqual(a.json(), { adjusted: 1, ids: [first] });
    assert.equal(
      (await amounts())[first],
      12,
      'concurrent retry must apply once',
    );
    assert.equal(
      (await connection`SELECT user_id FROM inventory_adjustment_batches`)[0]
        ?.user_id,
      USER_ID,
    );
    assert.equal(
      (await send([{ inventoryItemId: first, deltaQuantity: 4 }], key))
        .statusCode,
      409,
    );
    assert.equal((await amounts())[first], 12);
    await assert.rejects(
      adjustInventory(database, {
        shopId: SHOP_ID,
        userId: randomUUID(),
        key,
        adjustments: batch,
      }),
      { statusCode: 409 },
    );
    assert.equal(
      (await amounts())[first],
      12,
      'another user cannot replay a saved result',
    );
    assert.deepEqual(
      await adjustInventory(database, {
        shopId: otherShop,
        userId: USER_ID,
        key,
        adjustments: [{ inventoryItemId: other, deltaQuantity: 2 }],
      }),
      { adjusted: 1, ids: [other] },
    );
    assert.equal(
      (await amounts())[other],
      12,
      'another shop has an independent retry namespace',
    );
    assert.equal(
      (
        await send([
          { inventoryItemId: first, deltaQuantity: 1 },
          { inventoryItemId: other, deltaQuantity: 1 },
        ])
      ).statusCode,
      403,
    );
    assert.equal(
      (await amounts())[first],
      12,
      'foreign item rejects entire batch',
    );
    assert.equal(
      (await send([...batch, ...batch])).statusCode,
      400,
      'duplicate IDs are ambiguous',
    );

    const admin = await buildCatalogApp('admin');
    const member = await buildCatalogApp('member');
    try {
      admin.use({ db: database });
      member.use({ db: database });
      const request = {
        method: 'POST',
        url: '/api/v1/inventory/adjust',
        payload: {
          adjustments: [{ inventoryItemId: second, deltaQuantity: -2 }],
        },
        headers: { 'idempotency-key': randomUUID() },
      } as const;
      const applied = await admin.app.inject(request);
      assert.equal(applied.statusCode, 200, applied.body);
      assert.deepEqual(
        (await admin.app.inject(request)).json(),
        applied.json(),
      );
      assert.equal((await member.app.inject(request)).statusCode, 403);
      assert.equal(
        (await amounts())[second],
        8,
        'admin replay applies once, member replay applies nothing',
      );

      // Sequential positive adjustments exceeding numeric(12,3) fail with 400
      const large = await send([
        { inventoryItemId: first, deltaQuantity: 600_000_000 },
      ]);
      assert.equal(large.statusCode, 200, large.body);
      const overflow = await send([
        { inventoryItemId: first, deltaQuantity: 500_000_000 },
      ]);
      assert.equal(overflow.statusCode, 400, overflow.body);
      assert.equal((await amounts())[first], 600_000_012);
    } finally {
      await admin.close();
      await member.close();
    }
  } finally {
    await h.close();
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await connection.end();
  }
});
