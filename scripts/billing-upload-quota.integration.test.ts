import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';

process.env.BILLING_QUOTAS_ENABLED = 'true';

test('grouped presign reserves one shop slot and shares recipe capacity with manual creates', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(testDatabaseUrl!, { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  try {
    const { presignDocument, mediaUploadServices } = await import('../src/lib/mediaUploads.js');
    const { RecipePersistence } = await import('../src/modules/recipes/recipe.persistence.js');
    const { recipeSchema } = await import('../src/modules/recipes/contracts.js');
    const { readShopUsage } = await import('../src/modules/billing/usage.persistence.js');
    const shopId = randomUUID();
    const otherShopId = randomUUID();
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const orderId = randomUUID();
    await sql`insert into shops (id, name, slug, timezone) values
      (${shopId}, 'Upload quota', ${shopId}, 'UTC'), (${otherShopId}, 'Other shop', ${otherShopId}, 'UTC')`;
    await sql`insert into users (id, email) values
      (${userId}, ${`${userId}@example.test`}), (${otherUserId}, ${`${otherUserId}@example.test`})`;
    await sql`insert into orders (id, shop_id, order_number) values (${orderId}, ${shopId}, 1)`;
    await sql`insert into recipes (shop_id, name, status)
      select ${shopId}, 'Existing recipe ' || i, 'verified' from generate_series(1, 4) i`;

    const deps = { ...mediaUploadServices, db, createPresignedUploadUrl: async (path: string) => path };
    const sources = [
      { originalFilename: 'front.jpg', contentType: 'image/jpeg', byteSize: 2 },
      { originalFilename: 'back.jpg', contentType: 'image/jpeg', byteSize: 2 },
    ];
    const presign = (body: unknown, selectedShop = shopId, actor = userId) => presignDocument(deps, {
      body, shopId: selectedShop, userId: actor, currency: 'USD', role: 'owner',
    });

    const receipt = { clientRequestId: randomUUID(), kind: 'receipt', sources };
    const first = await presign(receipt);
    assert.deepEqual(await presign(receipt, shopId, otherUserId), first);
    assert.deepEqual(await presign({ uploadId: first.uploadId }, shopId, otherUserId), first);
    assert.equal(first.sources.length, 2);
    await assert.rejects(presign(receipt, otherShopId), { statusCode: 404 });
    for (let i = 0; i < 9; i++) await presign({ kind: 'receipt', sources });
    const usage = await readShopUsage(db, shopId, new Date());
    assert.equal(usage.receipts.used, 0);
    assert.equal(usage.receipts.reserved, 10);
    assert.equal((await readShopUsage(db, otherShopId, new Date())).receipts.reserved, 0);
    await assert.rejects(presign({ kind: 'receipt', sources }), {
      statusCode: 409, code: 'QUOTA_EXCEEDED',
      details: { resource: 'receipts', limit: 10, resetsAt: usage.receipts.resetsAt },
    });
    assert.deepEqual(await presign(receipt), first);

    const recipes = new RecipePersistence();
    const imported = { clientRequestId: randomUUID(), kind: 'product', sources };
    const results = await Promise.allSettled([
      recipes.createRecipe(shopId, recipeSchema.parse({
        name: 'Manual', ingredients: [{ rawName: 'Flour', quantity: 1, rawSrcUnit: 'g' }],
      })),
      presign(imported),
    ]);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(rejected?.reason.code, 'QUOTA_EXCEEDED');
    const current = await readShopUsage(db, shopId, new Date());
    assert.equal(current.recipes.used + current.recipes.reserved, 5);
    const [manual, product] = results;
    if (manual?.status === 'fulfilled') {
      await recipes.archiveRecipe(shopId, manual.value.id, false);
      await presign(imported);
    } else {
      assert.equal(product?.status, 'fulfilled');
    }
    assert.equal((await presign(imported, shopId, otherUserId)).uploadId, imported.clientRequestId);
    const final = await readShopUsage(db, shopId, new Date());
    assert.deepEqual(final.recipes, { limit: 5, used: 4, reserved: 1 });
    await assert.rejects(presign({ kind: 'recipe', sources }), { code: 'QUOTA_EXCEEDED' });
    const order = await presign({ kind: 'order', orderId, sources });
    assert.ok(order.uploadId);
    assert.deepEqual(await readShopUsage(db, shopId, new Date()), final);
  } finally {
    await Promise.all([sql.end(), appSql.end()]);
  }
});
