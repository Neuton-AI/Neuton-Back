import { and, eq, ilike, ne, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { recipes } from '../db/schema/index.js';

type RecipeNamingDb = Pick<Database, 'select'>;

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export async function resolveUniqueRecipeName(
  db: RecipeNamingDb,
  shopId: string,
  desiredName: string,
  excludeRecipeId?: string,
): Promise<string> {
  const name = desiredName.trim();
  if (name.length === 0) return name;

  const prefix = escapeLikePattern(name);
  const selfFilter = excludeRecipeId ? [ne(recipes.id, excludeRecipeId)] : [];

  const counted = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(recipes)
    .where(
      and(
        eq(recipes.shopId, shopId),
        ilike(recipes.name, `${prefix}%`),
        ...selfFilter,
      ),
    );
  const existing = counted[0]?.count ?? 0;
  if (existing === 0) return name;

  const siblings = await db
    .select({ name: recipes.name })
    .from(recipes)
    .where(
      and(
        eq(recipes.shopId, shopId),
        ilike(recipes.name, `${prefix} (%`),
        ...selfFilter,
      ),
    );
  const taken = new Set<string>(
    siblings.map((row: { name: string }) => row.name),
  );

  let ordinal = existing + 1;
  while (taken.has(`${name} (${ordinal})`)) ordinal += 1;
  return `${name} (${ordinal})`;
}
