import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as tables from '../src/db/schema/index.js';
import { recipes } from '../src/db/schema/index.js';
import { costRecipe } from '../src/modules/recipes/recipe.costing.js';
import { buildCatalogApp, SHOP_ID } from './support/catalogApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { versionedMutationHeaders } from './support/versionedMutation.js';

const databaseUrl = testDatabaseUrl;
test('real database rejects foreign recipe links and accepts owned links', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const namespace = `links_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(databaseUrl), {
    max: 2,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  const h = await buildCatalogApp();
  try {
    await connection.unsafe(`CREATE SCHEMA ${namespace};
      CREATE TABLE ${namespace}.shops (LIKE public.shops INCLUDING ALL);
      CREATE TABLE ${namespace}.shop_billing (LIKE public.shop_billing INCLUDING ALL);
      CREATE TABLE ${namespace}.receipt_usage_periods (LIKE public.receipt_usage_periods INCLUDING ALL);
      CREATE TABLE ${namespace}.document_usage (LIKE public.document_usage INCLUDING ALL);
      CREATE TABLE ${namespace}.categories (LIKE public.categories INCLUDING ALL);
      CREATE TABLE ${namespace}.inventory_items (LIKE public.inventory_items INCLUDING ALL);
      CREATE TABLE ${namespace}.recipes (LIKE public.recipes INCLUDING ALL);
      CREATE TABLE ${namespace}.document_versions (LIKE public.document_versions INCLUDING ALL);
      CREATE TABLE ${namespace}.document_mutations (LIKE public.document_mutations INCLUDING ALL);
      CREATE TABLE ${namespace}.media_uploads (LIKE public.media_uploads INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_ingredients (LIKE public.recipe_ingredients INCLUDING ALL);
      CREATE TABLE ${namespace}.recipe_photos (LIKE public.recipe_photos INCLUDING ALL);`);
    const database = drizzle(connection, { schema: tables });
    h.use({ db: database, deleteObject: () => Promise.resolve(undefined) });
    const foreignShop = randomUUID();
    const foreignCategory = randomUUID();
    const ownedCategory = randomUUID();
    const foreignInventory = randomUUID();
    const ownedInventory = randomUUID();
    const recipe = randomUUID();
    await connection`INSERT INTO shops(country_code, id,name,slug) VALUES ('ES', ${SHOP_ID},'Catalog shop',${SHOP_ID})`;
    await connection`INSERT INTO categories(id,shop_id,name) VALUES (${foreignCategory},${foreignShop},'Foreign'),(${ownedCategory},${SHOP_ID},'Owned')`;
    await connection`INSERT INTO inventory_items(id,shop_id,name,raw_material_name,unit,base_unit,base_unit_amount,base_unit_cost)
      VALUES (${foreignInventory},${foreignShop},'Foreign flour','flour','kg','g',1000,0.01),(${ownedInventory},${SHOP_ID},'Owned flour','flour','kg','g',1000,0.01)`;
    await connection`INSERT INTO recipes(id,shop_id,name,status) VALUES (${recipe},${SHOP_ID},'Original','unverified')`;
    await connection`INSERT INTO document_versions(shop_id,id,kind,updated_at) VALUES (${SHOP_ID},${recipe},'recipe',100)`;
    const ingredient = {
      extractedName: 'Flour',
      rawMaterialName: 'Flour',
      quantity: 1,
      rawSrcUnit: 'kg',
      inventoryItemId: foreignInventory,
    };
    for (const method of ['POST', 'PATCH'] as const) {
      const url = `/api/v1/recipes${method === 'PATCH' ? `/${recipe}` : ''}`;
      for (const payload of [
        { name: 'Blocked', ingredients: [ingredient] },
        {
          name: 'Blocked',
          categoryId: foreignCategory,
          ingredients: [{ ...ingredient, inventoryItemId: ownedInventory }],
        },
      ]) {
        const headers =
          method === 'PATCH' ? versionedMutationHeaders() : undefined;
        const response = await h.app.inject({ method, url, payload, headers });
        assert.equal(response.statusCode, 403, response.body);
      }
    }
    const verification = await h.app.inject({
      method: 'POST',
      url: `/api/v1/recipes/${recipe}/verify`,
      payload: { ingredients: [ingredient] },
      headers: versionedMutationHeaders(),
    });
    assert.equal(verification.statusCode, 403, verification.body);
    assert.deepEqual(
      [...(await connection`SELECT name,status FROM recipes`)],
      [{ name: 'Original', status: 'unverified' }],
    );
    const valid = await h.app.inject({
      method: 'POST',
      url: '/api/v1/recipes',
      payload: {
        name: 'Valid',
        categoryId: ownedCategory,
        ingredients: [{ ...ingredient, inventoryItemId: ownedInventory }],
      },
    });
    assert.equal(valid.statusCode, 201, valid.body);
    assert.equal(
      (await connection`SELECT inventory_item_id FROM recipe_ingredients`)[0]
        ?.inventory_item_id,
      ownedInventory,
    );

    // Historical malformed links must not reveal another shop's stock/costs.
    await connection`INSERT INTO recipe_ingredients(shop_id,recipe_id,inventory_item_id,extracted_name,raw_material_name,raw_src_unit,quantity,base_unit,base_unit_amount)
      VALUES (${SHOP_ID},${recipe},${foreignInventory},'Original flour','flour','kg',1,'g',1000)`;
    const [row] = await database
      .select()
      .from(recipes)
      .where(eq(recipes.id, recipe));
    assert.ok(row);
    // Keep the global-price join inside this isolated fixture as well.
    await connection.unsafe(
      `CREATE TABLE ${namespace}.general_prices (LIKE public.general_prices INCLUDING ALL)`,
    );
    const costing = await costRecipe(SHOP_ID, row, '30', '25', database);
    assert.equal(costing.costComplete, false);
    assert.equal(costing.ingredients[0]?.retrievedName, 'Original flour');
    assert.equal(costing.ingredients.at(0)?.currentQuantity, 0);
  } finally {
    await h.close();
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await connection.end();
  }
});
