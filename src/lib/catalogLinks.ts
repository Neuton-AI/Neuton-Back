import { and, eq, inArray, or } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  categories,
  generalPrices,
  inventoryItems,
  shops,
} from '../db/schema/index.js';
import { forbidden } from './errors.js';
import type { CatalogLinkBaseUnits } from './recipeEdits.js';

export function priceAvailableToShop() {
  return or(
    eq(generalPrices.manualShopId, shops.id),
    eq(generalPrices.countryCode, shops.countryCode),
  );
}

export async function assertCatalogLinks(
  database: Pick<Database, 'select'>,
  shopId: string,
  input: {
    categoryId?: string | null;
    ingredients?: readonly {
      inventoryItemId?: string | null;
      generalPriceId?: string | null;
    }[];
  },
): Promise<CatalogLinkBaseUnits> {
  if (input.categoryId) {
    const [category] = await database
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(eq(categories.id, input.categoryId), eq(categories.shopId, shopId)),
      )
      .for('key share');
    if (!category) throw forbidden('Category must belong to this shop');
  }
  const inventoryBaseUnits = new Map<string, string | null>();
  const ids = [
    ...new Set(
      input.ingredients?.flatMap((item) =>
        item.inventoryItemId ? [item.inventoryItemId] : [],
      ) ?? [],
    ),
  ];
  if (ids.length) {
    const owned = await database
      .select({ id: inventoryItems.id, baseUnit: inventoryItems.baseUnit })
      .from(inventoryItems)
      .where(
        and(eq(inventoryItems.shopId, shopId), inArray(inventoryItems.id, ids)),
      )
      .for('key share');
    if (owned.length !== ids.length)
      throw forbidden('Ingredient inventory must belong to this shop');
    for (const row of owned) {
      inventoryBaseUnits.set(row.id, row.baseUnit);
    }
  }
  const generalPriceBaseUnits = new Map<string, string | null>();
  const priceIds = [
    ...new Set(
      input.ingredients?.flatMap((item) =>
        item.generalPriceId ? [item.generalPriceId] : [],
      ) ?? [],
    ),
  ];
  if (priceIds.length) {
    const prices = await database
      .select({ id: generalPrices.id, baseUnit: generalPrices.baseUnit })
      .from(generalPrices)
      .innerJoin(shops, eq(shops.id, shopId))
      .where(and(inArray(generalPrices.id, priceIds), priceAvailableToShop()))
      .for('key share', { of: generalPrices });
    if (prices.length !== priceIds.length)
      throw forbidden('Ingredient price must be available to this shop');
    for (const row of prices) {
      generalPriceBaseUnits.set(row.id, row.baseUnit ?? null);
    }
  }
  return { inventoryBaseUnits, generalPriceBaseUnits };
}
