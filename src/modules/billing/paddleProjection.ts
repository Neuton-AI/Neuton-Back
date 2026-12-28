import { and, eq, isNull, ne, or } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  paddleAdjustments,
  paddleCheckoutIntents,
  paddleUpgrades,
  shopBilling,
} from '../../db/schema/billing.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { reconcileDowngrade } from './downgrade.js';
import {
  type FailedRenewal,
  type PaddlePayment,
  type PaddleSubscription,
  projectPaddlePlan,
  refundCancellationMode,
  revokedPaymentIds,
} from './paddleEntitlement.js';
import { planForPaddlePrice } from './paddlePrices.js';
import type {
  PaddleAdjustmentRecord,
  PaddleEnvironment,
  PaddleReader,
} from './paddleReader.js';
import { sameBillingPeriod } from './paddleUpgradeApi.js';
import { lockShopQuota } from './quota.persistence.js';
import { configuredUpgradeApi, type Upgrade, upgradeScope } from './upgrade.js';

type Billing = typeof shopBilling.$inferSelect;
export type CheckoutIntent = typeof paddleCheckoutIntents.$inferSelect;
export type Projection = ((
  transaction: DatabaseTransaction,
  now: Date,
) => Promise<void>) & {
  cancelPending?: boolean;
};
type UpgradeResult = {
  change: Upgrade;
  payment?: PaddlePayment;
  status?: 'completed' | 'declined' | 'failed';
};

const pollInterval = 5 * 60_000;
export const nextPaddleRead = (now: Date) =>
  new Date(now.getTime() + pollInterval);

function recordedPayment(billing: Billing): PaddlePayment | null {
  const { paymentId, paidPlan, paidFrom, paidThrough } = billing;
  return paymentId && paidPlan && paidFrom && paidThrough
    ? {
        id: paymentId,
        plan: paidPlan,
        period: { startsAt: paidFrom, endsAt: paidThrough },
      }
    : null;
}

async function readRenewals(
  reader: PaddleReader,
  subscription: PaddleSubscription,
) {
  return subscription.plan &&
    (subscription.status === 'active' || subscription.status === 'past_due')
    ? reader.listRenewals(subscription.id, subscription.customerId)
    : [];
}

async function readRenewalFailures(
  reader: PaddleReader,
  subscription: PaddleSubscription,
) {
  return subscription.status === 'past_due' && subscription.plan
    ? reader.listRenewalFailures(subscription.id, subscription.customerId)
    : [];
}

async function reconcileProjectionUpgrade(
  transaction: DatabaseTransaction,
  shopId: string,
  upgrade: UpgradeResult,
): Promise<{ payment?: PaddlePayment; pending: boolean }> {
  const [change] = await transaction
    .select()
    .from(paddleUpgrades)
    .where(eq(paddleUpgrades.shopId, shopId));
  if (change?.id !== upgrade.change.id || change.status !== 'confirming') {
    return { pending: false };
  }
  if (!upgrade.status) return { payment: upgrade.payment, pending: true };

  await transaction
    .update(paddleUpgrades)
    .set({ status: upgrade.status })
    .where(
      and(
        eq(paddleUpgrades.shopId, shopId),
        eq(paddleUpgrades.id, change.id),
        eq(paddleUpgrades.status, 'confirming'),
      ),
    );
  return { payment: upgrade.payment, pending: false };
}

function prepareWrite(
  shopId: string,
  environment: PaddleEnvironment,
  billing: Billing | undefined,
  subscription: PaddleSubscription,
  payment: PaddlePayment | null,
  renewals: PaddlePayment[],
  intent?: CheckoutIntent,
  upgrade?: UpgradeResult,
  failures: FailedRenewal[] = [],
  adjustments: PaddleAdjustmentRecord[] = [],
  cancelPending = false,
): Projection {
  const write: Projection = async (transaction, now) => {
    await lockShopQuota(transaction, shopId);
    const [current] = await transaction
      .select()
      .from(shopBilling)
      .where(eq(shopBilling.shopId, shopId));
    if (current?.projectionVersion !== billing?.projectionVersion)
      throw new Error('Shop billing changed during Paddle read');

    if (intent) {
      const [openIntent] = await transaction
        .select()
        .from(paddleCheckoutIntents)
        .where(
          and(
            eq(paddleCheckoutIntents.id, intent.id),
            isNull(paddleCheckoutIntents.closedAt),
          ),
        )
        .for('update');
      if (
        !openIntent ||
        openIntent.transactionId !== intent.transactionId ||
        openIntent.priceId !== intent.priceId ||
        openIntent.customerId !== intent.customerId ||
        openIntent.shopId !== shopId ||
        openIntent.environment !== environment
      )
        return;
    }
    const [otherShop] = await transaction
      .select({ id: shopBilling.shopId })
      .from(shopBilling)
      .where(
        and(
          ne(shopBilling.shopId, shopId),
          eq(shopBilling.environment, environment),
          or(
            eq(shopBilling.customerId, subscription.customerId),
            eq(shopBilling.subscriptionId, subscription.id),
          ),
        ),
      )
      .limit(1);
    if (otherShop) return;

    let effectivePayment = payment;
    let upgradePending = false;
    if (upgrade) {
      const outcome = await reconcileProjectionUpgrade(
        transaction,
        shopId,
        upgrade,
      );
      effectivePayment = outcome.payment ?? payment;
      upgradePending = outcome.pending;
    }
    const recorded =
      !intent && current?.renewalFailureId && current.renewalFailedAt
        ? { id: current.renewalFailureId, failedAt: current.renewalFailedAt }
        : null;
    const state = projectPaddlePlan(
      subscription,
      effectivePayment,
      renewals,
      now,
      { recorded, failures },
      adjustments,
    );
    const downgradePending =
      !intent && current
        ? await reconcileDowngrade(
            transaction,
            current,
            subscription,
            state.payment,
            now,
          )
        : false;
    const followUp = upgradePending || downgradePending || cancelPending;
    const regularRead = followUp
      ? new Date(now.getTime() + 15_000)
      : nextPaddleRead(now);
    const reconcileAt =
      state.accessUntil &&
      state.accessUntil > now &&
      state.accessUntil < regularRead
        ? state.accessUntil
        : regularRead;
    const values = {
      environment,
      customerId: subscription.customerId,
      subscriptionId: subscription.id,
      providerStatus: subscription.status,
      plan: state.plan,
      accessUntil: state.accessUntil,
      cancellationAt: subscription.cancellationAt,
      paymentId: state.payment?.id ?? null,
      paidPlan: state.payment?.plan ?? null,
      paidFrom: state.payment?.period.startsAt ?? null,
      paidThrough: state.payment?.period.endsAt ?? null,
      renewalFailureId: state.renewalFailure?.id ?? null,
      renewalFailedAt: state.renewalFailure?.failedAt ?? null,
      refundCancelAt: cancelPending ? now : null,
      reconcileAt: subscription.status === 'canceled' ? null : reconcileAt,
      projectionVersion: (current?.projectionVersion ?? 0) + 1,
      updatedAt: now,
    };
    if (current) {
      await transaction
        .update(shopBilling)
        .set(values)
        .where(eq(shopBilling.shopId, shopId));
    } else {
      await transaction.insert(shopBilling).values({ shopId, ...values });
    }
    if (intent) await closeIntent(intent, transaction, now);
    for (const adjustment of adjustments) {
      const row = {
        environment,
        id: adjustment.id,
        subscriptionId: adjustment.subscriptionId,
        customerId: adjustment.customerId,
        transactionId: adjustment.transactionId,
        action: adjustment.action,
        adjustmentType: adjustment.type,
        status: adjustment.status,
        updatedAt: adjustment.updatedAt,
      };
      await transaction
        .insert(paddleAdjustments)
        .values(row)
        .onConflictDoUpdate({
          target: [paddleAdjustments.environment, paddleAdjustments.id],
          set: row,
        });
    }
  };
  return write;
}

async function closeIntent(
  intent: CheckoutIntent,
  transaction: DatabaseTransaction,
  now: Date,
) {
  if (!intent.transactionId) return;
  await transaction
    .update(paddleCheckoutIntents)
    .set({ closedAt: now })
    .where(
      and(
        eq(paddleCheckoutIntents.id, intent.id),
        eq(paddleCheckoutIntents.transactionId, intent.transactionId),
        isNull(paddleCheckoutIntents.closedAt),
      ),
    );
}

export async function prepareCheckout(
  db: Database,
  reader: PaddleReader,
  intent: CheckoutIntent,
): Promise<Projection | undefined> {
  if (!intent.transactionId) return;
  const [billing] = await db
    .select()
    .from(shopBilling)
    .where(eq(shopBilling.shopId, intent.shopId));
  if (
    (billing?.environment && billing.environment !== intent.environment) ||
    (billing?.customerId && billing.customerId !== intent.customerId) ||
    (billing?.subscriptionId && billing.providerStatus !== 'canceled')
  )
    return;

  const purchase = await reader.getTransaction(intent.transactionId);
  if (purchase.customer_id !== intent.customerId) return;
  if (purchase.status === 'canceled')
    return (transaction, now) => closeIntent(intent, transaction, now);
  const plan = planForPaddlePrice(intent.environment, purchase.priceId);
  if (
    purchase.status !== 'completed' ||
    purchase.origin !== 'api' ||
    !purchase.subscription_id ||
    purchase.priceId !== intent.priceId ||
    !plan ||
    !purchase.billing_period
  )
    return;
  if (billing?.subscriptionId === purchase.subscription_id) return;

  const subscription = await reader.getSubscription(purchase.subscription_id);
  if (
    subscription.customerId !== intent.customerId ||
    (!subscription.plan && subscription.status !== 'canceled')
  )
    return;
  const [renewals, failures] = await Promise.all([
    readRenewals(reader, subscription),
    readRenewalFailures(reader, subscription),
  ]);
  if (
    subscription.plan !== plan &&
    subscription.status !== 'canceled' &&
    renewals.length === 0
  )
    return;
  return prepareWrite(
    intent.shopId,
    intent.environment,
    billing,
    subscription,
    { id: purchase.id, plan, period: purchase.billing_period },
    renewals,
    intent,
    undefined,
    failures,
  );
}

async function readUpgrade(
  database: Database,
  billing: Billing,
  subscription: PaddleSubscription,
): Promise<UpgradeResult | undefined> {
  const [change] = await database
    .select()
    .from(paddleUpgrades)
    .where(
      and(
        eq(paddleUpgrades.shopId, billing.shopId),
        eq(paddleUpgrades.status, 'confirming'),
      ),
    );
  if (
    !change ||
    change.environment !== billing.environment ||
    change.customerId !== subscription.customerId ||
    change.subscriptionId !== subscription.id
  )
    return;
  if (subscription.status === 'canceled') return { change, status: 'failed' };
  const api = configuredUpgradeApi(change.environment);
  if (!api) return { change };
  const scope = upgradeScope(change);
  const transaction = await api.findPayment(scope);
  if (transaction?.status === 'canceled') return { change, status: 'declined' };
  if (transaction?.status !== 'completed') return { change };
  if (
    !subscription.period ||
    !sameBillingPeriod(subscription.period, scope.period)
  )
    return { change, status: 'completed' };
  if (subscription.plan !== 'team') return { change };
  return {
    change,
    status: 'completed',
    payment: { id: transaction.id, plan: 'team', period: scope.period },
  };
}

export async function prepareSubscription(
  database: Database,
  reader: PaddleReader,
  billing: Billing,
  now = new Date(),
): Promise<Projection | undefined> {
  if (
    !billing.subscriptionId ||
    !billing.environment ||
    billing.providerStatus === 'canceled'
  )
    return;
  let subscription = await reader.getSubscription(billing.subscriptionId);
  if (billing.customerId !== subscription.customerId)
    throw new Error('Paddle subscription customer changed');
  const [renewals, failures, upgrade, adjustments] = await Promise.all([
    readRenewals(reader, subscription),
    readRenewalFailures(reader, subscription),
    readUpgrade(database, billing, subscription),
    reader.listAdjustments(subscription.id, subscription.customerId),
  ]);
  const recorded = recordedPayment(billing);
  const mode = refundCancellationMode(
    subscription,
    recorded,
    renewals,
    revokedPaymentIds(adjustments),
    now,
  );
  let cancelPending = false;
  if (mode) {
    try {
      const canceled = await reader.cancelSubscription(subscription.id, mode);
      if (
        canceled.id !== subscription.id ||
        canceled.customerId !== subscription.customerId
      ) {
        throw new Error('Paddle returned a different subscription');
      }
      subscription = canceled;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'Paddle returned a different subscription'
      )
        throw error;
      cancelPending = true;
    }
  }
  const write = prepareWrite(
    billing.shopId,
    billing.environment,
    billing,
    subscription,
    recorded,
    renewals,
    undefined,
    upgrade,
    failures,
    adjustments,
    cancelPending,
  );
  write.cancelPending = cancelPending;
  return write;
}
