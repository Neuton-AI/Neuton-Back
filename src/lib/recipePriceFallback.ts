import type { Database } from '../db/client.js';
import { generalPrices } from '../db/schema/index.js';
import type { PriceResult } from './supermarket/product-search.js';
import type { ProductSearch } from './supermarket/scrapy-api.js';
import { normalizeProductPrice } from './supermarket/productConversion.js';

export function normalizePriceName(name: string): string {
  return name.trim().toLowerCase().replace(/[׳״'"’]/g, '').replace(/\s+/g, ' ');
}

// Code-point ordering is independent of host locale and input order. Include
// every conversion field so conflicting copies of a SKU also have a stable tie.
function tieKey(product: PriceResult): string {
  return JSON.stringify([product.itemCode, product.chainId, product.itemName,
    product.unitQty, product.quantity, product.itemPrice]);
}

export function selectFallbackProduct(results: PriceResult[]): PriceResult | null {
  return [...results].filter(product => Number.isFinite(product.score)).sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const left = tieKey(a);
    const right = tieKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  })[0] ?? null;
}

type FallbackIngredient = {
  rawMaterialName: string;
  inventoryItemId?: string | null;
  generalPriceId?: string | null;
};
export type PreparedRecipePrices = ReadonlyMap<string, ReturnType<typeof normalizeProductPrice>>;

/** Call before opening a transaction; cache successes and failures per extraction. */
export async function prepareRecipeFallbackPrices(
  ingredients: readonly FallbackIngredient[],
  search: ProductSearch,
): Promise<PreparedRecipePrices> {
  const matches = new Map<string, ReturnType<typeof normalizeProductPrice>>();
  for (const ingredient of ingredients) {
    if (ingredient.inventoryItemId || ingredient.generalPriceId) continue;
    const query = ingredient.rawMaterialName.trim();
    const key = normalizePriceName(query);
    if (!key || matches.has(key)) continue;
    try {
      const product = selectFallbackProduct(await search(query));
      matches.set(key, product ? normalizeProductPrice(product, key) : null);
    } catch {
      matches.set(key, null);
    }
  }
  return matches;
}

/** Persist prepared results in the caller's short recipe transaction. No feed I/O. */
export async function persistRecipeFallbackPrices(
  database: Pick<Database, 'insert'>,
  countryCode: string,
  matches: PreparedRecipePrices,
): Promise<Map<string, string>> {
  const savedIds = new Map<string, string>();
  for (const query of [...matches.keys()].sort()) {
    const price = matches.get(query);
    if (price) savedIds.set(query, await saveScrapyPrice(database, countryCode, price));
  }
  return savedIds;
}

export async function saveScrapyPrice(
  database: Pick<Database, 'insert'>,
  countryCode: string,
  price: NonNullable<ReturnType<typeof normalizeProductPrice>>,
): Promise<string> {
  const [saved] = await database.insert(generalPrices).values({ ...price, countryCode })
    .onConflictDoUpdate({
      target: [generalPrices.countryCode, generalPrices.rawMaterialName, generalPrices.sku],
      set: price,
    })
    .returning({ id: generalPrices.id });
  if (!saved) throw new Error('General price upsert returned no row');
  return saved.id;
}
