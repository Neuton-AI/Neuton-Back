import { and, eq, isNull, sql } from 'drizzle-orm';
import { documentUsage, receiptUsagePeriods } from '../../db/schema/billing.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { env } from '../../env.js';
import { AppError } from '../../lib/errors.js';
import { readShopUsage, receiptPeriod } from './usage.persistence.js';

type Resource = 'recipes' | 'receipts';
type Usage = Awaited<ReturnType<typeof readShopUsage>>;
type UsageKind = 'receipt' | 'recipe';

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
  transaction: DatabaseTransaction, shopId: string, kind: UsageKind, documentId: string,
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
  const leaseSeconds = Math.max(24 * 60 * 60, env.UPLOAD_URL_TTL_SECONDS);
  await transaction.insert(documentUsage).values({
    shopId, kind, documentId, periodStart, leaseUntil: new Date(now.getTime() + leaseSeconds * 1000),
  });
}

export async function assertRecipeExtractionCapacity(
  transaction: DatabaseTransaction, shopId: string, uploadId?: string,
) {
  if (!env.BILLING_QUOTAS_ENABLED) return;
  if (uploadId) {
    const [admitted] = await transaction.select({ id: documentUsage.documentId }).from(documentUsage)
      .where(uploadUsageScope(shopId, 'recipe', uploadId)).limit(1);
    if (admitted) return;
  }
  await assertRecipeCapacity(transaction, shopId);
}

export async function settleUploadUsage(
  transaction: DatabaseTransaction, shopId: string, kind: UsageKind, uploadId: string, now: Date,
) {
  // Legacy receipts admitted before metering have no reservation to settle.
  await transaction.update(documentUsage).set({ committedAt: now, leaseUntil: null })
    .where(and(uploadUsageScope(shopId, kind, uploadId), isNull(documentUsage.committedAt)));
}
