import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleDowngrades, shopBilling } from '../../db/schema/billing.js';
import { AppError, forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import type { PaddlePayment, PaddleSubscription } from './paddleEntitlement.js';
import { PaddleHttpError } from './paddleHttp.js';
import { paddlePriceForPlan } from './paddlePrices.js';
import { lockShopQuota } from './quota.persistence.js';
import { configuredUpgradeApi, lockBillingOwner } from './upgrade.js';

type Store = Pick<Database, 'select'>;
type Billing = typeof shopBilling.$inferSelect;
type Downgrade = typeof paddleDowngrades.$inferSelect;
const renewalLock = 30 * 60_000;
const verificationWindow = 2 * 60_000;
const conflict = () =>
  new AppError(
    409,
    'BILLING_DOWNGRADE_CONFLICT',
    'The renewal changed or is too close. Refresh plan usage and check Billing.',
  );
const unavailable = () =>
  new AppError(
    503,
    'BILLING_DOWNGRADE_UNAVAILABLE',
    'Could not verify your subscription with Paddle. Try again.',
  );

function isBound(billing: Billing | undefined, request: Downgrade) {
  return (
    billing?.environment === request.environment &&
    billing.subscriptionId === request.subscriptionId &&
    billing.customerId === request.customerId
  );
}

async function billingRows(store: Store, shopId: string) {
  const [billing] = await store
    .select()
    .from(shopBilling)
    .where(eq(shopBilling.shopId, shopId));
  const [request] = await store
    .select()
    .from(paddleDowngrades)
    .where(eq(paddleDowngrades.shopId, shopId));
  return {
    billing,
    request: request && isBound(billing, request) ? request : undefined,
  };
}

function getOffer(billing: Billing | undefined, now: Date) {
  if (
    !billing?.environment ||
    !billing.customerId ||
    !billing.subscriptionId ||
    !billing.paidFrom ||
    !billing.paidThrough ||
    billing.paidFrom > now ||
    billing.paidThrough <= now ||
    billing.plan !== 'team' ||
    billing.paidPlan !== 'team' ||
    billing.providerStatus !== 'active' ||
    billing.cancellationAt
  ) {
    return;
  }
  const api = configuredUpgradeApi(billing.environment);
  const soloPriceId = paddlePriceForPlan(billing.environment, 'solo');
  const teamPriceId = paddlePriceForPlan(billing.environment, 'team');
  if (!api || !soloPriceId || !teamPriceId) return;
  return {
    api,
    teamPriceId,
    periodStart: billing.paidFrom,
    scope: {
      environment: billing.environment,
      subscriptionId: billing.subscriptionId,
      customerId: billing.customerId,
      soloPriceId,
      effectiveAt: billing.paidThrough,
    },
  };
}

function nearRenewal(effectiveAt: Date, now: Date) {
  return +effectiveAt - +now <= renewalLock;
}

export async function readDowngradeOptions(
  store: Store,
  shopId: string,
  now: Date,
) {
  const { billing, request } = await billingRows(store, shopId);
  if (
    request &&
    (request.status === 'confirming' || request.status === 'scheduled')
  ) {
    const { status, effectiveAt } = request;
    if (billing?.cancellationAt)
      return { status: 'conflict' as const, effectiveAt };
    if (status === 'scheduled' && effectiveAt <= now)
      return { status: 'renewing' as const, effectiveAt };
    return { status, effectiveAt };
  }
  const offer = getOffer(billing, now);
  if (offer) {
    const { effectiveAt } = offer.scope;
    if (nearRenewal(effectiveAt, now))
      return { status: 'locked' as const, effectiveAt };
    const failed =
      request?.status === 'failed' && +request.effectiveAt === +effectiveAt;
    return {
      status: failed ? ('failed' as const) : ('available' as const),
      effectiveAt,
    };
  }
  return undefined;
}

function matchesDowngradeSource(
  source: Awaited<
    ReturnType<NonNullable<ReturnType<typeof configuredUpgradeApi>>['source']>
  >,
  offer: NonNullable<ReturnType<typeof getOffer>>,
  effectiveAt: Date,
): boolean {
  const [firstItem] = source.items;
  return (
    source.customer_id === offer.scope.customerId &&
    source.status === 'active' &&
    source.collection_mode === 'automatic' &&
    source.currency_code === 'USD' &&
    source.items.length === 1 &&
    firstItem?.price.id === offer.teamPriceId &&
    firstItem.quantity === 1 &&
    source.scheduled_change === null &&
    Boolean(source.current_billing_period) &&
    source.current_billing_period !== null &&
    +source.current_billing_period.startsAt === +offer.periodStart &&
    +source.current_billing_period.endsAt === +effectiveAt &&
    Boolean(source.next_billed_at) &&
    +new Date(source.next_billed_at ?? '') === +effectiveAt
  );
}

function matchesScheduledSoloResult(
  result: Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof configuredUpgradeApi>>['scheduleSolo']
    >
  >,
  scope: NonNullable<ReturnType<typeof getOffer>>['scope'],
  id: string,
  effectiveAt: Date,
): boolean {
  const [firstItem] = result.items;
  return (
    result.customer_id === scope.customerId &&
    result.status === 'active' &&
    result.scheduled_change === null &&
    result.items.length === 1 &&
    firstItem?.quantity === 1 &&
    firstItem.price.id === scope.soloPriceId &&
    result.custom_data?.neuton_downgrade === id &&
    Boolean(result.next_billed_at) &&
    +new Date(result.next_billed_at ?? '') === +effectiveAt
  );
}

function isPermanentDowngradeClientError(error: unknown): boolean {
  return (
    error instanceof PaddleHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status)
  );
}

function currentRequest(request: Downgrade | undefined, boundary: Date) {
  return request &&
    +request.effectiveAt === +boundary &&
    (request.status === 'confirming' || request.status === 'scheduled')
    ? { status: request.status, effectiveAt: request.effectiveAt }
    : undefined;
}

export async function scheduleDowngrade(
  database: Database,
  actor: ActorContext,
  effectiveAt: Date,
) {
  if (actor.role !== 'owner')
    throw forbidden('Only a shop owner can change the plan');
  const shopId = actor.shop.id;
  const { billing, request } = await billingRows(database, shopId);
  if (billing?.cancellationAt) throw conflict();
  const pending = currentRequest(request, effectiveAt);
  if (pending) return pending;
  const offer = getOffer(billing, new Date());
  if (
    !offer ||
    +offer.scope.effectiveAt !== +effectiveAt ||
    nearRenewal(effectiveAt, new Date())
  )
    throw conflict();
  const { api, scope } = offer;
  const source = await api.source(scope.subscriptionId).catch(() => {
    throw unavailable();
  });
  if (!matchesDowngradeSource(source, offer, effectiveAt)) {
    const { billing: latest, request: latestRequest } = await billingRows(
      database,
      shopId,
    );
    const concurrent = currentRequest(latestRequest, effectiveAt);
    if (concurrent && !latest?.cancellationAt) return concurrent;
    throw conflict();
  }

  const id = randomUUID();
  const claim = await database.transaction(async (transaction) => {
    await lockBillingOwner(transaction, actor);
    const { billing: latest, request: latestRequest } = await billingRows(
      transaction,
      shopId,
    );
    if (latest?.cancellationAt) throw conflict();
    const concurrent = currentRequest(latestRequest, effectiveAt);
    if (concurrent) return concurrent;
    const now = new Date();
    const current = getOffer(latest, now);
    if (
      !current ||
      latest?.projectionVersion !== billing?.projectionVersion ||
      +current.scope.effectiveAt !== +effectiveAt ||
      nearRenewal(effectiveAt, now)
    ) {
      throw conflict();
    }
    const values = {
      ...scope,
      shopId,
      id,
      ownerId: actor.user.id,
      requestedAt: now,
      status: 'confirming' as const,
    };
    await transaction
      .insert(paddleDowngrades)
      .values(values)
      .onConflictDoUpdate({ target: paddleDowngrades.shopId, set: values });
    await transaction
      .update(shopBilling)
      .set({
        reconcileAt: now,
        projectionVersion: sql`${shopBilling.projectionVersion} + 1`,
      })
      .where(eq(shopBilling.shopId, shopId));
    return undefined;
  });
  if (claim) return claim;

  let status: Downgrade['status'] = 'confirming';
  try {
    const result = await api.scheduleSolo(
      scope.subscriptionId,
      scope.soloPriceId,
      id,
      source.custom_data,
    );
    if (matchesScheduledSoloResult(result, scope, id, effectiveAt)) {
      status = 'scheduled';
    }
  } catch (error) {
    if (isPermanentDowngradeClientError(error)) {
      status = 'failed';
    }
  }
  if (status !== 'confirming') {
    await database.transaction(async (transaction) => {
      await lockShopQuota(transaction, shopId);
      const [changed] = await transaction
        .update(paddleDowngrades)
        .set({ status })
        .where(
          and(
            eq(paddleDowngrades.shopId, shopId),
            eq(paddleDowngrades.id, id),
            eq(paddleDowngrades.status, 'confirming'),
          ),
        )
        .returning({ id: paddleDowngrades.id });
      if (changed) {
        await transaction
          .update(shopBilling)
          .set({
            reconcileAt: new Date(),
            projectionVersion: sql`${shopBilling.projectionVersion} + 1`,
          })
          .where(eq(shopBilling.shopId, shopId));
      }
    });
  }
  return { status, effectiveAt };
}

export async function reconcileDowngrade(
  store: Pick<Database, 'select' | 'update'>,
  billing: Billing,
  subscription: PaddleSubscription,
  payment: PaddlePayment | null,
  now: Date,
) {
  const [request] = await store
    .select()
    .from(paddleDowngrades)
    .where(eq(paddleDowngrades.shopId, billing.shopId));
  if (!request || request.status === 'closed' || !isBound(billing, request))
    return false;
  const { effectiveAt } = request;
  let status = request.status;
  if (
    subscription.status === 'canceled' ||
    (payment?.plan === 'solo' && payment.period.startsAt >= effectiveAt)
  ) {
    await store
      .update(paddleDowngrades)
      .set({ status: 'closed' })
      .where(eq(paddleDowngrades.shopId, billing.shopId));
    return false;
  }
  if (subscription.cancellationAt) return false;

  const boundaryMatches =
    now >= effectiveAt ||
    (subscription.nextBilledAt && +subscription.nextBilledAt === +effectiveAt);
  const matches =
    boundaryMatches &&
    subscription.priceId === request.soloPriceId &&
    subscription.downgradeReference === request.id;
  if (matches) {
    status = 'scheduled';
  } else if (
    status === 'scheduled' ||
    (status === 'confirming' &&
      +now - +request.requestedAt >= verificationWindow)
  ) {
    status = 'failed';
  }
  if (status !== request.status) {
    await store
      .update(paddleDowngrades)
      .set({ status })
      .where(
        and(
          eq(paddleDowngrades.shopId, billing.shopId),
          eq(paddleDowngrades.id, request.id),
          eq(paddleDowngrades.status, request.status),
        ),
      );
  }
  return status === 'confirming';
}
