import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { type Plan, plans } from './plans.js';

type Queryable = Pick<Database, 'execute'>;
type Period = { startsAt: string; endsAt: string; timezone: string };

export async function receiptPeriod(
  database: Queryable,
  shopId: string,
  now: Date,
): Promise<Period> {
  const instant = now.toISOString();
  const [period] = await database.execute<Period>(sql`
    WITH settings AS (
      SELECT coalesce((SELECT name FROM pg_timezone_names WHERE name = shops.timezone), 'UTC') AS zone
      FROM shops WHERE id = ${shopId}
    ), latest AS (
      SELECT * FROM receipt_usage_periods
      WHERE shop_id = ${shopId} AND starts_at <= ${instant}::timestamptz
      ORDER BY starts_at DESC LIMIT 1
    ), candidates AS (
      SELECT settings.zone, latest.starts_at, latest.ends_at, latest.timezone,
        date_trunc('month', ${instant}::timestamptz AT TIME ZONE settings.zone) AS local_start,
        (date_trunc('month', latest.ends_at AT TIME ZONE latest.timezone) + interval '1 month')
          AT TIME ZONE settings.zone AS transitioned_end
      FROM settings LEFT JOIN latest ON true
    )
    SELECT CASE
      WHEN ${instant}::timestamptz < ends_at THEN starts_at
      WHEN ${instant}::timestamptz < transitioned_end THEN ends_at
      ELSE local_start AT TIME ZONE zone
    END AS "startsAt", CASE
      WHEN ${instant}::timestamptz < ends_at THEN ends_at
      WHEN ${instant}::timestamptz < transitioned_end THEN transitioned_end
      ELSE (local_start + interval '1 month') AT TIME ZONE zone
    END AS "endsAt",
    CASE WHEN ${instant}::timestamptz < ends_at THEN timezone ELSE zone END AS timezone
    FROM candidates
  `);
  if (!period) throw new Error('Usage shop no longer exists');
  return period;
}

type UsageCounts = {
  plan: Plan;
  savedRecipes: number;
  reservedRecipes: number;
  processedReceipts: number;
  reservedReceipts: number;
};

export async function readShopUsage(
  database: Queryable,
  shopId: string,
  now: Date,
) {
  const period = await receiptPeriod(database, shopId, now);
  const [counts] = await database.execute<UsageCounts>(sql`
    SELECT coalesce((SELECT CASE
        WHEN access_until <= ${now.toISOString()}::timestamptz THEN 'free' ELSE plan END
      FROM shop_billing WHERE shop_id = ${shopId}), 'free') AS "plan",
      (SELECT count(*)::int FROM recipes WHERE shop_id = ${shopId}
        AND is_active AND (status IN ('verified', 'unverified') OR NOT EXISTS (
          SELECT 1 FROM media_uploads
          WHERE media_uploads.recipe_id = recipes.id AND media_uploads.shop_id = recipes.shop_id
            AND media_uploads.kind = 'recipe'
        ))) AS "savedRecipes",
      (count(*) FILTER (WHERE kind = 'recipe' AND lease_until IS NOT NULL))::int AS "reservedRecipes",
      (count(*) FILTER (WHERE kind = 'receipt' AND period_start = ${period.startsAt}::timestamptz
        AND committed_at IS NOT NULL))::int AS "processedReceipts",
      (count(*) FILTER (WHERE kind = 'receipt' AND period_start = ${period.startsAt}::timestamptz
        AND lease_until IS NOT NULL))::int AS "reservedReceipts"
    FROM document_usage WHERE shop_id = ${shopId}
  `);
  if (!counts) throw new Error('Billing usage counts unavailable');
  const limits = plans[counts.plan];
  return {
    plan: counts.plan,
    recipes: {
      used: counts.savedRecipes,
      reserved: counts.reservedRecipes,
      limit: limits.recipeLimit,
    },
    receipts: {
      used: counts.processedReceipts,
      reserved: counts.reservedReceipts,
      limit: limits.monthlyReceiptLimit,
      resetsAt: new Date(period.endsAt).toISOString(),
    },
  };
}
