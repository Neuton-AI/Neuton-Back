import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { documentUsage, receiptUsagePeriods } from '../../db/schema/billing.js';
import type { mediaUploads } from '../../db/schema/uploads.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { env } from '../../env.js';
import { AppError } from '../../lib/errors.js';
import { readShopUsage, receiptPeriod } from './usage.persistence.js';

type Resource = 'recipes' | 'receipts';
type Usage = Awaited<ReturnType<typeof readShopUsage>>;
type UsageKind = 'receipt' | 'recipe';
type Upload = typeof mediaUploads.$inferSelect;

function leaseEnd(now: Date) {
  const seconds = Math.max(24 * 60 * 60, env.UPLOAD_URL_TTL_SECONDS);
  return new Date(now.getTime() + seconds * 1000);
}

function uploadUsageScope(shopId: string, kind: UsageKind, uploadId: string) {
  return and(
    eq(documentUsage.shopId, shopId),
    eq(documentUsage.kind, kind),
    eq(documentUsage.documentId, uploadId),
  );
}

export async function lockShopQuota(
  transaction: DatabaseTransaction,
  shopId: string,
) {
  await transaction.execute(
    sql`SELECT id FROM shops WHERE id = ${shopId} FOR NO KEY UPDATE`,
  );
}

export async function assertRecipeCapacity(
  transaction: DatabaseTransaction,
  shopId: string,
) {
  await lockShopQuota(transaction, shopId);
  assertCapacity(
    await readShopUsage(transaction, shopId, new Date()),
    'recipes',
  );
}

function assertCapacity(usage: Usage, resource: Resource) {
  const { used, reserved, limit } = usage[resource];
  if (used + reserved >= limit) {
    const details =
      resource === 'receipts'
        ? { resource, limit, resetsAt: usage.receipts.resetsAt }
        : { resource, limit };
    const message =
      resource === 'receipts'
        ? 'Monthly receipt limit reached'
        : 'Recipe limit reached';
    throw new AppError(409, 'QUOTA_EXCEEDED', message, details);
  }
}

export async function reserveUploadCapacity(
  transaction: DatabaseTransaction,
  shopId: string,
  kind: UsageKind,
  documentId: string,
  replace = false,
) {
  await lockShopQuota(transaction, shopId);
  const now = new Date();
  assertCapacity(
    await readShopUsage(transaction, shopId, now),
    kind === 'receipt' ? 'receipts' : 'recipes',
  );
  let periodStart: Date | null = null;
  if (kind === 'receipt') {
    const period = await receiptPeriod(transaction, shopId, now);
    periodStart = new Date(period.startsAt);
    await transaction
      .insert(receiptUsagePeriods)
      .values({
        shopId,
        startsAt: periodStart,
        endsAt: new Date(period.endsAt),
        timezone: period.timezone,
      })
      .onConflictDoNothing();
  }
  const hold = {
    periodStart,
    leaseUntil: leaseEnd(now),
    leaseToken: randomUUID(),
    releasedAt: null,
  };
  if (replace) {
    await transaction
      .update(documentUsage)
      .set(hold)
      .where(uploadUsageScope(shopId, kind, documentId));
  } else {
    await transaction
      .insert(documentUsage)
      .values({ shopId, kind, documentId, ...hold });
  }
  return hold.leaseToken;
}

export async function settleUploadUsage(
  transaction: DatabaseTransaction,
  upload: Upload,
  token: string,
  now: Date,
) {
  const [settled] = await transaction
    .update(documentUsage)
    .set({ committedAt: now, leaseUntil: null })
    .where(
      and(
        uploadUsageScope(upload.shopId, upload.kind, upload.id),
        eq(documentUsage.leaseToken, token),
        isNotNull(documentUsage.leaseUntil),
      ),
    )
    .returning({ id: documentUsage.documentId });
  if (!settled) throw new Error('Upload reservation could not be settled');
}

async function readUploadHold(
  transaction: DatabaseTransaction,
  upload: Upload,
) {
  const [hold] = await transaction
    .select()
    .from(documentUsage)
    .where(uploadUsageScope(upload.shopId, upload.kind, upload.id))
    .limit(1);
  return hold;
}

export async function refreshUploadHold(
  transaction: DatabaseTransaction,
  upload: Upload,
) {
  const hold = await readUploadHold(transaction, upload);
  if (!hold) throw new Error('Upload reservation is missing');
  if (upload.processedAt || hold.committedAt) return hold.leaseToken;

  const now = new Date();
  if (hold.leaseUntil && (hold.leaseUntil > now || upload.queuedAt)) {
    await transaction
      .update(documentUsage)
      .set({ leaseUntil: leaseEnd(now) })
      .where(uploadUsageScope(upload.shopId, upload.kind, upload.id));
    return hold.leaseToken;
  }

  if (hold.leaseUntil)
    await releaseUploadHold(transaction, upload, hold.leaseToken, now);
  return reserveUploadCapacity(
    transaction,
    upload.shopId,
    upload.kind,
    upload.id,
    true,
  );
}

export async function matchesUploadHold(
  transaction: DatabaseTransaction,
  upload: Upload,
  token: string,
  expiredBefore?: Date,
) {
  const hold = await readUploadHold(transaction, upload);
  return (
    hold?.leaseUntil != null &&
    hold.leaseToken === token &&
    (!expiredBefore || hold.leaseUntil <= expiredBefore)
  );
}

export type UploadHoldReleaseOutcome =
  'released' | 'already_released' | 'stale_attempt' | 'zero_rows_affected';

export interface UploadHoldReleaseResult {
  outcome: UploadHoldReleaseOutcome;
  affectedRowCount: number;
}

export async function inspectUploadHoldState(
  transaction: DatabaseTransaction,
  upload: Upload,
  token: string,
  expiredBefore?: Date,
): Promise<
  'reserved' | 'committed' | 'already_released' | 'stale_attempt' | 'unknown'
> {
  const hold = await readUploadHold(transaction, upload);
  if (!hold) return 'unknown';
  if (hold.committedAt != null) return 'committed';
  if (hold.leaseToken !== token) return 'stale_attempt';
  if (hold.releasedAt != null && hold.leaseUntil == null) {
    return 'already_released';
  }
  if (
    hold.leaseUntil != null &&
    (!expiredBefore || hold.leaseUntil <= expiredBefore)
  ) {
    return 'reserved';
  }
  return 'stale_attempt';
}

export async function releaseUploadHold(
  transaction: DatabaseTransaction,
  upload: Upload,
  token: string,
  now = new Date(),
): Promise<UploadHoldReleaseResult> {
  const released = await transaction
    .update(documentUsage)
    .set({ releasedAt: now, leaseUntil: null })
    .where(
      and(
        uploadUsageScope(upload.shopId, upload.kind, upload.id),
        eq(documentUsage.leaseToken, token),
        isNotNull(documentUsage.leaseUntil),
      ),
    )
    .returning({ id: documentUsage.documentId });
  if (released.length > 0) {
    return { outcome: 'released', affectedRowCount: released.length };
  }
  const hold = await readUploadHold(transaction, upload);
  if (
    hold?.leaseToken === token &&
    hold.releasedAt != null &&
    !hold.leaseUntil
  ) {
    return { outcome: 'already_released', affectedRowCount: 0 };
  }
  if (hold && hold.leaseToken !== token) {
    return { outcome: 'stale_attempt', affectedRowCount: 0 };
  }
  return { outcome: 'zero_rows_affected', affectedRowCount: 0 };
}

export async function releaseAbandonedUploads(database: Database) {
  return database.execute(sql`
    WITH expired AS (
      SELECT d.shop_id, d.kind, d.document_id
      FROM document_usage d JOIN media_uploads u ON u.id = d.document_id AND u.shop_id = d.shop_id
      WHERE d.lease_until <= now() AND u.queued_at IS NULL
      ORDER BY d.lease_until FOR UPDATE OF u SKIP LOCKED LIMIT 100
    )
    UPDATE document_usage d SET released_at = now(), lease_until = NULL FROM expired
    WHERE (d.shop_id, d.kind, d.document_id) = (expired.shop_id, expired.kind, expired.document_id)
      AND d.lease_until <= now()
    RETURNING d.document_id
  `);
}

export async function findExpiredQueuedUploads(database: Database, now: Date) {
  return database.execute<{
    uploadId: string;
    shopId: string;
    quotaLeaseToken: string;
    kind: UsageKind;
  }>(sql`
    SELECT u.id AS "uploadId", u.shop_id AS "shopId", d.lease_token AS "quotaLeaseToken", u.kind
    FROM document_usage d JOIN media_uploads u ON u.id = d.document_id AND u.shop_id = d.shop_id
    WHERE d.lease_until <= ${now.toISOString()}::timestamptz AND u.queued_at IS NOT NULL AND u.processed_at IS NULL
      AND u.kind IN ('receipt', 'recipe')
    ORDER BY d.lease_until LIMIT 25
  `);
}

export async function deferQueuedUploadExpiry(
  database: Database,
  shopId: string,
  uploadId: string,
  token: string,
  cutoff: Date,
) {
  await database
    .update(documentUsage)
    .set({ leaseUntil: new Date(cutoff.getTime() + 5 * 60_000) })
    .where(
      and(
        eq(documentUsage.shopId, shopId),
        eq(documentUsage.documentId, uploadId),
        eq(documentUsage.leaseToken, token),
        lte(documentUsage.leaseUntil, cutoff),
      ),
    );
}
