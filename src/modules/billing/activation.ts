import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { billingRollout } from '../../db/schema/billing.js';

type ActivationDatabase = Pick<Database, 'execute' | 'select'>;

export async function activateBilling(database: ActivationDatabase, requestedCutoff: Date) {
  const requested = requestedCutoff.toISOString();
  await database.execute(sql`
    INSERT INTO billing_rollout (id, receipt_metering_starts_at)
    VALUES (true, ${requested}::timestamptz)
    ON CONFLICT (id) DO NOTHING
  `);
  await database.execute(sql`
    INSERT INTO document_usage (shop_id, kind, document_id, committed_at)
    SELECT recipes.shop_id, 'recipe', recipes.id, rollout.receipt_metering_starts_at
    FROM recipes
    JOIN billing_rollout rollout ON rollout.id
    WHERE recipes.is_active
      AND recipes.created_at <= rollout.receipt_metering_starts_at
      AND (recipes.storage_path IS NULL OR recipes.status IN ('verified', 'unverified'))
    ON CONFLICT DO NOTHING
  `);
  await database.execute(sql`
    INSERT INTO document_usage (shop_id, kind, document_id, lease_until)
    SELECT uploads.shop_id, 'recipe', uploads.id, now() + interval '24 hours'
    FROM media_uploads uploads
    JOIN billing_rollout rollout ON rollout.id
    WHERE uploads.kind IN ('recipe', 'product')
      AND uploads.processed_at IS NULL
      AND uploads.created_at <= rollout.receipt_metering_starts_at
    ON CONFLICT DO NOTHING
  `);
  const [rollout] = await database.select({
    receiptMeteringStartsAt: billingRollout.receiptMeteringStartsAt,
  }).from(billingRollout);
  if (!rollout) throw new Error('Billing activation cutoff was not stored');
  return rollout.receiptMeteringStartsAt;
}
