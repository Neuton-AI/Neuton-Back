import { sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../db/types.js';
import { AppError } from '../../lib/errors.js';
import { readShopUsage } from './usage.persistence.js';

export async function lockShopQuota(transaction: DatabaseTransaction, shopId: string) {
  await transaction.execute(sql`SELECT id FROM shops WHERE id = ${shopId} FOR NO KEY UPDATE`);
}

export async function assertRecipeCapacity(transaction: DatabaseTransaction, shopId: string) {
  await lockShopQuota(transaction, shopId);
  const { recipes } = await readShopUsage(transaction, shopId, new Date());
  if (recipes.used + recipes.reserved >= recipes.limit) {
    throw new AppError(409, 'QUOTA_EXCEEDED', 'Recipe limit reached', {
      resource: 'recipes', limit: recipes.limit,
    });
  }
}
