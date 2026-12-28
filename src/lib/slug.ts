import { and, eq, ne } from 'drizzle-orm';
import slugify from 'slugify';
import type { Database } from '../db/client.js';
import { RESERVED_SLUGS } from '../db/schema/enums.js';
import { shops } from '../db/schema/index.js';

type SlugDatabase =
  Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export async function generateUniqueSlug(
  shopName: string,
  db: SlugDatabase,
  options: { excludeShopId?: string } = {},
): Promise<string> {
  const baseSlug = slugify(shopName, { lower: true, strict: true, trim: true });
  if (!baseSlug) {
    throw new Error('Cannot derive a slug from the supplied shop name');
  }

  const exists = async (candidate: string): Promise<boolean> => {
    const conditions = [eq(shops.slug, candidate)];
    if (options.excludeShopId) {
      conditions.push(ne(shops.id, options.excludeShopId));
    }
    const rows = await db
      .select({ id: shops.id })
      .from(shops)
      .where(and(...conditions))
      .limit(1);
    return rows.length > 0;
  };

  const safeBase = RESERVED_SLUGS.some((reserved) => reserved === baseSlug)
    ? `${baseSlug}-shop`
    : baseSlug;

  let candidate = safeBase;
  let counter = 1;
  while (await exists(candidate)) {
    candidate = `${safeBase}-${counter}`;
    counter += 1;
  }
  return candidate;
}
