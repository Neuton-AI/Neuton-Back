import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { documentUsage, receiptUsagePeriods } from '../../db/schema/billing.js';
import type { mediaUploads } from '../../db/schema/uploads.js';
import type { Database } from '../../db/client.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { env } from '../../env.js';
import { AppError } from '../../lib/errors.js';
import { readShopUsage, receiptPeriod } from './usage.persistence.js';

type Resource = 'recipes' | 'receipts';
type Usage = Awaited<ReturnType<typeof readShopUsage>>;
type UsageKind = 'receipt' | 'recipe';
type Upload = typeof mediaUploads.$inferSelect;

function usageKind(kind: Upload['kind']): UsageKind {
  return kind === 'receipt' ? 'receipt' : 'recipe';
}

function leaseEnd(now: Date) {
  const seconds = Math.max(24 * 60 * 60, env.UPLOAD_URL_TTL_SECONDS);
  return new Date(now.getTime() + seconds * 1000);
}

function uploadUsageScope(shopId: string, kind: UsageKind, uploadId: string) {
  return and(eq(documentUsage.shopId, shopId), eq(documentUsage.kind, kind), eq(documentUsage.documentId, uploadId));
}

export async function lockShopQuota(transaction: DatabaseTransaction, shopId: string) {
  await transaction.execute(sql`SELECT id FROM shops WHERE id = ${shopId} FOR NO KEY UPDATE`);
}

export async function assertRecipeCapacity(transaction: DatabaseTransaction, shopId: string) {
  await lockShopQuota(transaction, shopId);
  assertCapacity(await readShopUsage(transaction, shopId, new Date()), 'recipes');
}

function assertCapacity(usage: Usage, resource: Resource) {
  const { used, reserved, limit } = usage[resource];
  if (used + reserved >= limit) {
    const details = resource === 'receipts' ? { resource, limit, resetsAt: usage.receipts.resetsAt } : { resource, limit };
    const message = resource === 'receipts' ? 'Monthly receipt limit reached' : 'Recipe limit reached';
    throw new AppError(409, 'QUOTA_EXCEEDED', message, details);
  }
}

export async function reserveUploadCapacity(
  transaction: DatabaseTransaction, shopId: string, kind: UsageKind, documentId: string, replace = false,
) {
  await lockShopQuota(transaction, shopId);
  const now = new Date();
  assertCapacity(await readShopUsage(transaction, shopId, now), kind === 'receipt' ? 'receipts' : 'recipes');
  let periodStart: Date | null = null;
  if (kind === 'receipt') {
    const period = await receiptPeriod(transaction, shopId, now);
    periodStart = new Date(period.startsAt);
    await transaction.insert(receiptUsagePeriods).values({
      shopId, startsAt: periodStart, endsAt: new Date(period.endsAt), timezone: period.timezone,
    }).onConflictDoNothing();
  }
  const hold = { periodStart, leaseUntil: leaseEnd(now), leaseToken: randomUUID(), releasedAt: null };
  if (replace) {
    await transaction.update(documentUsage).set(hold).where(uploadUsageScope(shopId, kind, documentId));
  } else {
    await transaction.insert(documentUsage).values({ shopId, kind, documentId, ...hold });
  }
  return hold.leaseToken;
}

export async function assertRecipeExtractionCapacity(
  transaction: DatabaseTransaction, shopId: string, uploadId?: string, token?: string,
) {
  if (!uploadId) return assertRecipeCapacity(transaction, shopId);
  if (!token) throw new Error('Recipe upload reservation is missing');
  const [admitted] = await transaction.select({ id: documentUsage.documentId }).from(documentUsage)
    .where(and(uploadUsageScope(shopId, 'recipe', uploadId), eq(documentUsage.leaseToken, token),
      isNotNull(documentUsage.leaseUntil))).limit(1);
  if (!admitted) throw new Error('Recipe upload reservation is no longer active');
}

export async function settleUploadUsage(
  transaction: DatabaseTransaction, upload: Upload, token: string | undefined, now: Date,
) {
  if (!token) throw new Error('Upload reservation is missing');
  const [settled] = await transaction.update(documentUsage).set({ committedAt: now, leaseUntil: null })
    .where(and(uploadUsageScope(upload.shopId, usageKind(upload.kind), upload.id), eq(documentUsage.leaseToken, token),
      isNotNull(documentUsage.leaseUntil))).returning({ id: documentUsage.documentId });
  if (!settled) throw new Error('Upload reservation could not be settled');
}

async function readUploadHold(transaction: DatabaseTransaction, upload: Upload) {
  const [hold] = await transaction.select().from(documentUsage)
    .where(uploadUsageScope(upload.shopId, usageKind(upload.kind), upload.id)).limit(1);
  return hold;
}

// The caller holds the upload row lock across renewal, expiry, and queue admission.
export async function refreshUploadHold(transaction: DatabaseTransaction, upload: Upload) {
  if (upload.kind === 'order') return;
  const hold = await readUploadHold(transaction, upload);
  if (upload.processedAt || hold?.committedAt) return hold?.leaseToken;
  if (!hold) return reserveUploadCapacity(transaction, upload.shopId, usageKind(upload.kind), upload.id);

  const now = new Date();
  if (hold.leaseUntil && (hold.leaseUntil > now || upload.queuedAt)) {
    await transaction.update(documentUsage).set({ leaseUntil: leaseEnd(now) })
      .where(uploadUsageScope(upload.shopId, usageKind(upload.kind), upload.id));
    return hold.leaseToken;
  }

  if (hold.leaseUntil) await releaseUploadHold(transaction, upload, hold.leaseToken, now);
  return reserveUploadCapacity(transaction, upload.shopId, usageKind(upload.kind), upload.id, true);
}

export async function matchesUploadHold(transaction: DatabaseTransaction, upload: Upload, token?: string, expiredBefore?: Date) {
  if (upload.kind === 'order') return true;
  if (!token) return false;
  const hold = await readUploadHold(transaction, upload);
  return hold?.leaseUntil != null && hold.leaseToken === token &&
    (!expiredBefore || hold.leaseUntil <= expiredBefore);
}

export async function releaseUploadHold(transaction: DatabaseTransaction, upload: Upload, token: string, now = new Date()) {
  await transaction.update(documentUsage).set({ releasedAt: now, leaseUntil: null }).where(and(
    uploadUsageScope(upload.shopId, usageKind(upload.kind), upload.id),
    eq(documentUsage.leaseToken, token), isNotNull(documentUsage.leaseUntil),
  ));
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
    uploadId: string; shopId: string; quotaLeaseToken: string; kind: 'receipt' | 'recipe' | 'product';
    storagePath: string; contentType: string; originalFilename: string | null;
  }>(sql`
    SELECT u.id AS "uploadId", u.shop_id AS "shopId", d.lease_token AS "quotaLeaseToken", u.kind,
      u.sources->0->>'storagePath' AS "storagePath", u.sources->0->>'contentType' AS "contentType",
      u.sources->0->>'originalFilename' AS "originalFilename"
    FROM document_usage d JOIN media_uploads u ON u.id = d.document_id AND u.shop_id = d.shop_id
    WHERE d.lease_until <= ${now.toISOString()}::timestamptz AND u.queued_at IS NOT NULL AND u.processed_at IS NULL
      AND u.kind IN ('receipt', 'recipe', 'product')
    ORDER BY d.lease_until LIMIT 25
  `);
}

export async function deferQueuedUploadExpiry(database: Database, shopId: string, uploadId: string, token: string, cutoff: Date) {
  await database.update(documentUsage).set({ leaseUntil: new Date(cutoff.getTime() + 5 * 60_000) }).where(and(
    eq(documentUsage.shopId, shopId), eq(documentUsage.documentId, uploadId), eq(documentUsage.leaseToken, token),
    lte(documentUsage.leaseUntil, cutoff),
  ));
}
