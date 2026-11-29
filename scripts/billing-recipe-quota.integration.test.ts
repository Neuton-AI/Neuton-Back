import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';

process.env.BILLING_QUOTAS_ENABLED = 'true';

test('only one create wins the final recipe slot and archiving frees it', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(testDatabaseUrl!, { max: 1 });
  const { sql: appSql } = await import('../src/db/client.js');
  try {
    const { RecipePersistence } = await import('../src/modules/recipes/recipe.persistence.js');
    const { recipeSchema } = await import('../src/modules/recipes/contracts.js');
    const shopId = randomUUID();
    await sql`insert into shops (id, name, slug) values (${shopId}, 'Recipe cap fixture', ${shopId})`;
    await sql`insert into recipes (shop_id, name, status)
      select ${shopId}, 'Existing recipe ' || i, 'verified' from generate_series(1, 4) i`;

    const recipes = new RecipePersistence();
    const create = (name: string) => recipes.createRecipe(shopId, recipeSchema.parse({
      name,
      ingredients: [{ rawName: 'Flour', quantity: 100, rawSrcUnit: 'g' }],
    }));
    const results = await Promise.allSettled([create('First request'), create('Second request')]);
    const accepted = results.find((result) => result.status === 'fulfilled');
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(accepted);
    assert.ok(rejected);
    assert.equal(rejected.reason.statusCode, 409);
    assert.equal(rejected.reason.code, 'QUOTA_EXCEEDED');
    assert.deepEqual(rejected.reason.details, { resource: 'recipes', limit: 5 });

    const edited = await recipes.editRecipe(shopId, accepted.value.id, { name: 'Edited at capacity' });
    assert.equal(edited.name, 'Edited at capacity');
    assert.equal(await recipes.archiveRecipe(shopId, accepted.value.id, false), true);
    const replacement = await create('Replacement');
    assert.equal(replacement.isActive, true);
    const [counts] = await sql`select count(*) filter (where is_active)::int as active, count(*)::int as stored
      from recipes where shop_id = ${shopId}`;
    assert.deepEqual({ ...counts }, { active: 5, stored: 6 });
  } finally {
    await Promise.all([sql.end(), appSql.end()]);
  }
});
