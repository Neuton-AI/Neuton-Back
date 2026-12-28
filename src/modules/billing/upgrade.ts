import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleUpgrades, shopBilling } from '../../db/schema/billing.js';
import { shopMembers } from '../../db/schema/identity.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { env } from '../../env.js';
import { AppError, forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import { type PaddleEnvironment, PaddleHttpError } from './paddleHttp.js';
import { paddlePriceForPlan } from './paddlePrices.js';
import {
  createPaddleUpgradeApi,
  sameBillingPeriod,
  upgradePayload,
} from './paddleUpgradeApi.js';
import { lockShopQuota } from './quota.persistence.js';

export type Upgrade = typeof paddleUpgrades.$inferSelect;
type Billing = typeof shopBilling.$inferSelect;
type Store = Pick<Database, 'select'>;
type Api = ReturnType<typeof createPaddleUpgradeApi>;
const keys = {
  sandbox: env.PADDLE_SANDBOX_API_KEY,
  live: env.PADDLE_LIVE_API_KEY,
};
const quoteLifetime = 120_000;
const conflict = () =>
  new AppError(
    409,
    'BILLING_UPGRADE_STALE',
    'This upgrade quote has changed. Request a new quote.',
  );
const unavailable = () =>
  new AppError(
    503,
    'BILLING_UPGRADE_UNAVAILABLE',
    'Could not prepare the upgrade. Try again.',
  );

export function configuredUpgradeApi(environment: PaddleEnvironment) {
  const key = keys[environment];
  return key ? createPaddleUpgradeApi(environment, key) : undefined;
}

export function upgradeScope(change: Upgrade) {
  return {
    reference: change.id,
    customerId: change.customerId,
    subscriptionId: change.subscriptionId,
    solo: change.soloPriceId,
    team: change.teamPriceId,
    period: { startsAt: change.periodStart, endsAt: change.periodEnd },
  };
}

async function billingRows(store: Store, shopId: string) {
  const [billing] = await store
    .select()
    .from(shopBilling)
    .where(eq(shopBilling.shopId, shopId));
  const [change] = await store
    .select()
    .from(paddleUpgrades)
    .where(eq(paddleUpgrades.shopId, shopId));
  return { billing, change };
}

function offer(billing: Billing | undefined, now: Date) {
  if (
    !billing?.environment ||
    !billing.customerId ||
    !billing.subscriptionId ||
    !billing.paidFrom ||
    !billing.paidThrough ||
    billing.paidThrough <= now ||
    billing.plan !== 'solo' ||
    billing.paidPlan !== 'solo' ||
    billing.providerStatus !== 'active' ||
    billing.cancellationAt ||
    billing.environment !== env.PADDLE_CHECKOUT_ENVIRONMENT
  )
    return;
  const api = configuredUpgradeApi(billing.environment);
  const soloPriceId = paddlePriceForPlan(billing.environment, 'solo');
  const teamPriceId = paddlePriceForPlan(billing.environment, 'team');
  if (!api || !soloPriceId || !teamPriceId) return;
  return {
    api,
    scope: {
      environment: billing.environment,
      customerId: billing.customerId,
      subscriptionId: billing.subscriptionId,
      soloPriceId,
      teamPriceId,
      periodStart: billing.paidFrom,
      periodEnd: billing.paidThrough,
    },
  };
}

export async function readUpgradeOptions(
  store: Store,
  shopId: string,
  now: Date,
) {
  const { billing, change } = await billingRows(store, shopId);
  const available = Boolean(offer(billing, now));
  const status = change?.status;
  if (status === 'confirming') return { available: false, status };
  if (!available) return;
  return {
    available,
    status: status === 'declined' ? status : ('idle' as const),
  };
}

export async function lockBillingOwner(
  transaction: DatabaseTransaction,
  actor: ActorContext,
) {
  await lockShopQuota(transaction, actor.shop.id);
  const [member] = await transaction
    .select({ role: shopMembers.role })
    .from(shopMembers)
    .where(
      and(
        eq(shopMembers.shopId, actor.shop.id),
        eq(shopMembers.userId, actor.user.id),
      ),
    )
    .for('share');
  if (member?.role !== 'owner')
    throw forbidden('Only a shop owner can change the plan');
}

function sameOffer(
  quoted: Upgrade,
  current: NonNullable<ReturnType<typeof offer>> | undefined,
) {
  if (!current) return false;
  const { scope } = current;
  return (
    scope.environment === quoted.environment &&
    scope.customerId === quoted.customerId &&
    scope.subscriptionId === quoted.subscriptionId &&
    scope.soloPriceId === quoted.soloPriceId &&
    scope.teamPriceId === quoted.teamPriceId &&
    +scope.periodStart === +quoted.periodStart &&
    +scope.periodEnd === +quoted.periodEnd
  );
}

async function getProviderQuote(api: Api, change: Upgrade) {
  const scope = upgradeScope(change);
  try {
    const source = await api.source(scope.subscriptionId);
    const [firstItem] = source.items;
    if (
      source.customer_id !== scope.customerId ||
      source.status !== 'active' ||
      source.collection_mode !== 'automatic' ||
      source.currency_code !== 'USD' ||
      source.items.length !== 1 ||
      firstItem?.price.id !== scope.solo ||
      firstItem.quantity !== 1 ||
      source.scheduled_change !== null ||
      !source.current_billing_period ||
      !sameBillingPeriod(source.current_billing_period, scope.period)
    )
      throw conflict();
    const payload = upgradePayload(scope, source.custom_data);
    const quote = await api.preview(scope, payload);
    if (quote.dueNow <= 0) throw unavailable();
    return { quote, payload };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
  }
}

export class UpgradeService {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async preview(actor: ActorContext) {
    if (actor.role !== 'owner')
      throw forbidden('Only a shop owner can upgrade the plan');
    const { billing, change } = await billingRows(this.database, actor.shop.id);
    const current = offer(billing, new Date());
    if (!current || change?.status === 'confirming') throw conflict();
    const draft: Upgrade = {
      ...current.scope,
      shopId: actor.shop.id,
      id: randomUUID(),
      ownerId: actor.user.id,
      dueNow: 0,
      nextTotal: 0,
      recurringTotal: 0,
      expiresAt: new Date(),
      status: 'quoted',
    };
    const { quote } = await getProviderQuote(current.api, draft);
    const expiresAt = new Date(Date.now() + quoteLifetime);
    await this.database.transaction(async (transaction) => {
      await lockBillingOwner(transaction, actor);
      const { billing, change } = await billingRows(transaction, actor.shop.id);
      if (
        !sameOffer(draft, offer(billing, new Date())) ||
        change?.status === 'confirming'
      )
        throw conflict();
      const values = { ...draft, ...quote, expiresAt };
      await transaction
        .insert(paddleUpgrades)
        .values(values)
        .onConflictDoUpdate({ target: paddleUpgrades.shopId, set: values });
    });
    return {
      id: draft.id,
      ...quote,
      currency: 'USD' as const,
      expiresAt,
      renewsAt: draft.periodEnd,
    };
  }

  private async markConfirming(actor: ActorContext, id: string) {
    return this.database.transaction(async (transaction) => {
      await lockBillingOwner(transaction, actor);
      const { billing, change: latest } = await billingRows(
        transaction,
        actor.shop.id,
      );
      const now = new Date();
      if (latest?.id !== id || latest.ownerId !== actor.user.id)
        throw conflict();
      if (latest.status !== 'quoted') return latest.status;
      if (latest.expiresAt <= now || !sameOffer(latest, offer(billing, now)))
        throw conflict();
      await transaction
        .update(paddleUpgrades)
        .set({ status: 'confirming' })
        .where(eq(paddleUpgrades.shopId, actor.shop.id));
      await transaction
        .update(shopBilling)
        .set({
          reconcileAt: now,
          projectionVersion: sql`${shopBilling.projectionVersion} + 1`,
        })
        .where(eq(shopBilling.shopId, actor.shop.id));
      return 'quoted' as const;
    });
  }

  private async applyUpgrade(
    actor: ActorContext,
    api: Api,
    change: Upgrade,
    payload: Awaited<ReturnType<typeof getProviderQuote>>['payload'],
  ) {
    try {
      await api.apply(change.subscriptionId, payload);
    } catch (error) {
      if (
        error instanceof PaddleHttpError &&
        (error.code === 'subscription_payment_declined' ||
          [401, 403].includes(error.status))
      ) {
        const state =
          error.code === 'subscription_payment_declined'
            ? 'declined'
            : 'failed';
        await this.database
          .update(paddleUpgrades)
          .set({ status: state })
          .where(
            and(
              eq(paddleUpgrades.shopId, actor.shop.id),
              eq(paddleUpgrades.id, change.id),
              eq(paddleUpgrades.status, 'confirming'),
            ),
          );
        return { status: state };
      }
    }
    return { status: 'confirming' as const };
  }

  async confirm(actor: ActorContext, id: string) {
    if (actor.role !== 'owner')
      throw forbidden('Only a shop owner can upgrade the plan');
    const { billing, change } = await billingRows(this.database, actor.shop.id);
    if (change?.id !== id || change.ownerId !== actor.user.id) throw conflict();
    if (change.status !== 'quoted') return { status: change.status };
    const current = offer(billing, new Date());
    if (
      !current ||
      !sameOffer(change, current) ||
      change.expiresAt <= new Date()
    )
      throw conflict();
    let payload: Awaited<ReturnType<typeof getProviderQuote>>['payload'];
    try {
      const refreshed = await getProviderQuote(current.api, change);
      const { quote } = refreshed;
      if (
        quote.dueNow !== change.dueNow ||
        quote.nextTotal !== change.nextTotal ||
        quote.recurringTotal !== change.recurringTotal
      )
        throw conflict();
      payload = refreshed.payload;
    } catch (error) {
      const { change: latest } = await billingRows(
        this.database,
        actor.shop.id,
      );
      if (
        latest?.id === id &&
        latest.ownerId === actor.user.id &&
        latest.status !== 'quoted'
      )
        return { status: latest.status };
      throw error;
    }

    const status = await this.markConfirming(actor, id);
    if (status !== 'quoted') return { status };
    return this.applyUpgrade(actor, current.api, change, payload);
  }
}
