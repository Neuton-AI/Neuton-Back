import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema/index.js';
import { verifyReceipt } from '../src/lib/verifyReceipt.js';
import { ReceiptsPersistence } from '../src/modules/receipts/receipts.persistence.js';
import { waitForBlockedTransactions } from './support/postgresLocks.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

// Opt in with a disposable database; never repoint the normal developer database.
const databaseUrl = testDatabaseUrl;
const skip = skipWithoutDisposableDatabase;

test('an edit queued behind verification preserves the verified receipt and its inventory', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl), { max: 4 });
  const db = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  const receiptId = randomUUID();
  const lineId = randomUUID();
  try {
    await db.insert(schema.shops).values({
      countryCode: 'ES',
      id: shopId,
      name: 'Receipt corrections',
      slug: shopId,
    });
    await db
      .insert(schema.users)
      .values({ id: userId, email: `${userId}@example.test` });
    await db.insert(schema.receipts).values({
      id: receiptId,
      shopId,
      status: 'unverified',
      merchantName: 'Original',
    });
    await db.insert(schema.receiptItems).values({
      id: lineId,
      receiptId,
      shopId,
      rawName: 'Flour',
      rawMaterialName: 'Flour',
      srcUnit: 'unit',
      quantity: '2',
      unitPrice: '4',
      baseUnit: 'g',
      baseUnitAmount: '500',
    });
    const persistence = new ReceiptsPersistence(db);
    assert.deepEqual((await persistence.detail(shopId, receiptId)).sources, []);
    assert.equal(
      (await persistence.edit(shopId, receiptId, { merchantName: 'Reviewed' }))
        .merchantName,
      'Reviewed',
    );
    let checkEdit: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid`,
      );
      assert.ok(lock);
      await new ReceiptsPersistence(tx).verify(shopId, userId, receiptId, {
        items: [{ id: lineId, accepted: true }],
      });
      const edit = persistence.edit(shopId, receiptId, {
        merchantName: 'Late edit',
      });
      checkEdit = assert.rejects(edit, { statusCode: 409 });
      void checkEdit.catch(() => undefined);
      await waitForBlockedTransactions(connection, lock.pid, 1);
    });
    await checkEdit;
    const persisted = await persistence.find(shopId, receiptId);
    assert.equal(persisted.status, 'verified');
    assert.equal(persisted.merchantName, 'Reviewed');
    const [inventory] = await db
      .select()
      .from(schema.inventoryItems)
      .where(eq(schema.inventoryItems.shopId, shopId));
    assert.equal(inventory?.baseUnitAmount, '1000.000');
  } finally {
    await db.delete(schema.shops).where(eq(schema.shops.id, shopId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await connection.end();
  }
});

test('verified purchases accumulate total base units and serialize concurrent SMA updates', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(databaseUrl), { max: 5 });
  const db = drizzle(connection, { schema });
  const shopId = randomUUID();
  const userId = randomUUID();
  try {
    await connection`INSERT INTO public.users(id,email, password_hash) VALUES (${userId}, 'receipt-inventory-test@example.com', 'unused-fixture-hash')`;
    await db.insert(schema.shops).values({
      countryCode: 'ES',
      id: shopId,
      name: 'Receipt inventory regression',
      slug: shopId,
    });
    async function purchase(cost: number, quantity: number, accepted = true) {
      const [receipt] = await db
        .insert(schema.receipts)
        .values({ shopId, status: 'unverified' })
        .returning();
      assert.ok(receipt);
      const [line] = await db
        .insert(schema.receiptItems)
        .values({
          receiptId: receipt.id,
          shopId,
          rawName: 'Flour',
          rawMaterialName: 'Flour',
          srcUnit: 'unit',
          quantity: String(quantity),
          unitPrice: String(cost * 500),
          baseUnit: 'g',
          baseUnitAmount: '500',
        })
        .returning();
      assert.ok(line);
      return {
        db,
        shopId,
        userId,
        receiptId: receipt.id,
        items: [{ id: line.id, accepted }],
      };
    }

    let lastPurchase: Awaited<ReturnType<typeof purchase>> | undefined;
    for (let cost = 1; cost <= 21; cost++) {
      lastPurchase = await purchase(cost, cost);
      await verifyReceipt(lastPurchase);
    }
    const [before] = await db
      .select()
      .from(schema.inventoryItems)
      .where(eq(schema.inventoryItems.shopId, shopId));
    assert.ok(before);
    assert.equal(before.baseUnitAmount, '115500.000');
    assert.equal(before.baseUnitAverageCost, '11.500000');
    assert.ok(lastPurchase);
    await assert.rejects(verifyReceipt(lastPurchase), /already verified/);

    const concurrent = await Promise.all([purchase(22, 2), purchase(23, 3)]);
    await Promise.all(concurrent.map(verifyReceipt));
    await verifyReceipt(await purchase(999, 100, false));
    const [after] = await db
      .select()
      .from(schema.inventoryItems)
      .where(eq(schema.inventoryItems.id, before.id));
    assert.ok(after);
    assert.equal(after.baseUnitAmount, '118000.000');
    assert.equal(after.baseUnitAverageCost, '13.500000');
    assert.equal(after.currentQuantity, '236.000');
  } finally {
    await db.delete(schema.shops).where(eq(schema.shops.id, shopId));
    await connection`DELETE FROM public.users WHERE id=${userId}`;
    await connection.end();
  }
});
