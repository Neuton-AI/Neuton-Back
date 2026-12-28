import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import type { PaddleSubscription as Subscription } from '../src/modules/billing/paddleEntitlement.js';
import type { PaddleReader as Reader } from '../src/modules/billing/paddleReader.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const prices = {
  team: 'pri_01m8mg4xjhdwjtj9ktdj02zqkw',
  solo: 'pri_01m8mg4xer766rrq7cpxaw9q59',
};
process.env.PADDLE_SANDBOX_TEAM_PRICE_ID = prices.team;
process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = prices.solo;

const subscriptionId = 'sub_01m8mk3er3ffg0tjbdzr4gn1n9';
const customerId = 'ctm_01m8mk338gn11f97ex74b98m1g';
const otherCustomerId = 'ctm_00000000000000000000000000';
const purchaseId = 'txn_01m8mk12kyxhty46r3pn8ac88r';
const renewalId = 'txn_01m8mn1cb656vq26ss2cbdjvz1';
const initial = {
  startsAt: new Date('2026-11-29T21:24:14.272Z'),
  endsAt: new Date('2026-12-29T21:24:14.272Z'),
};
const renewal = {
  startsAt: new Date('2026-11-29T21:57:40Z'),
  endsAt: new Date('2026-12-29T21:57:40Z'),
};

test('billing worker recovers a missed checkout, fences stale state, and applies a completed renewal', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { db, sql } = await import('../src/db/client.js');
  const { paddleCheckoutIntents, paddleEventInbox, shopBilling } = await import(
    '../src/db/schema/billing.js'
  );
  const { shops } = await import('../src/db/schema/identity.js');
  const { savePaddleEvent } = await import(
    '../src/modules/billing/paddleInbox.js'
  );
  const { PaddleBillingWorker } = await import(
    '../src/modules/billing/paddleWorker.js'
  );
  const { prepareSubscription } = await import(
    '../src/modules/billing/paddleProjection.js'
  );
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );

  let now = new Date('2026-11-29T21:25:00Z');
  let purchase: Awaited<ReturnType<Reader['getTransaction']>> = {
    id: purchaseId,
    customer_id: customerId,
    subscription_id: subscriptionId,
    status: 'completed',
    origin: 'api',
    billing_period: initial,
    items: [],
    priceId: prices.team,
  };
  let subscription: Subscription = {
    id: subscriptionId,
    customerId,
    status: 'active',
    plan: 'team',
    period: initial,
    cancellationAt: null,
  };
  let payments: Awaited<ReturnType<Reader['listRenewals']>> = [];
  let providerUnavailable = false;
  const reader: Reader = {
    getTransaction: () => {
      if (providerUnavailable)
        throw new Error('Paddle temporarily unavailable');
      return Promise.resolve(purchase);
    },
    getSubscription: () => Promise.resolve(subscription),
    listRenewals: () => Promise.resolve(payments),
    listRenewalFailures: () => Promise.resolve([]),
    listAdjustments: () => Promise.resolve([]),
    cancelSubscription: () => Promise.resolve(subscription),
  };
  const errors: unknown[] = [];
  const startWorker = () =>
    new PaddleBillingWorker(
      db,
      'sandbox',
      reader,
      (_context, error) => errors.push(error),
      () => now,
    );
  let worker = startWorker();
  const shopId = randomUUID();
  const otherShop = randomUUID();
  const eventIds: string[] = [];
  const ownBilling = () =>
    db
      .select()
      .from(shopBilling)
      .where(inArray(shopBilling.shopId, [shopId, otherShop]));
  const openIntent = {
    shopId,
    environment: 'sandbox',
    priceId: prices.team,
    customerId,
    transactionId: purchaseId,
    reconcileAt: now,
  } as const;
  const deliver = async (
    eventType: string,
    payload: Parameters<typeof savePaddleEvent>[1]['payload'],
  ) => {
    const event = {
      environment: 'sandbox',
      eventId: randomUUID(),
      eventType,
      occurredAt: now.toISOString(),
      payload,
    } as const;
    eventIds.push(event.eventId);
    await savePaddleEvent(db, event);
    await sql`update paddle_event_inbox set available_at = ${now.toISOString()} where event_id = ${event.eventId}`;
    assert.equal(await worker.processEvent(), true);
    return event;
  };

  const inboxTestLock = await sql.reserve();
  try {
    await inboxTestLock`select pg_advisory_lock(hashtext('test:paddle-event-inbox'))`;
    await db.insert(shops).values([
      { countryCode: 'ES', id: shopId, name: 'Sandbox shop', slug: shopId },
      {
        countryCode: 'ES',
        id: otherShop,
        name: 'Unrelated shop',
        slug: otherShop,
      },
    ]);
    const [intent] = await db
      .insert(paddleCheckoutIntents)
      .values({ ...openIntent, customerId: otherCustomerId })
      .returning();
    await deliver('transaction.completed', {
      id: purchaseId,
      subscription_id: subscriptionId,
      custom_data: { shopId: otherShop },
    });
    assert.equal((await ownBilling()).length, 0);
    await db
      .update(paddleCheckoutIntents)
      .set({ customerId })
      .where(eq(paddleCheckoutIntents.id, requireTestValue(intent).id));
    purchase = { ...purchase, priceId: 'pri_unknown' };
    await deliver('subscription.created', {
      id: subscriptionId,
      transaction_id: purchaseId,
    });
    assert.equal((await ownBilling()).length, 0);
    purchase = { ...purchase, priceId: prices.team, status: 'paid' };
    providerUnavailable = true;
    const retry = await deliver('transaction.completed', {
      id: purchaseId,
      subscription_id: subscriptionId,
    });
    assert.equal(await worker.processEvent(), false);
    providerUnavailable = false;
    now = new Date(now.getTime() + 6000);
    worker = startWorker();
    assert.equal(await worker.processEvent(), true);
    const [retried] = await db
      .select()
      .from(paddleEventInbox)
      .where(eq(paddleEventInbox.eventId, retry.eventId));
    assert.equal(retried?.attempts, 2);
    assert.equal((await ownBilling()).length, 0);

    purchase = { ...purchase, status: 'completed' };
    await Promise.all([worker.reconcileDue(), worker.reconcileDue()]);
    let [billing] = await ownBilling();
    assert.equal(billing?.shopId, shopId);
    assert.equal(billing.plan, 'team');
    assert.equal(billing.paymentId, purchaseId);
    assert.equal((await readShopUsage(db, otherShop, now)).plan, 'free');

    now = new Date('2026-11-29T21:50:00Z');
    subscription = { ...subscription, plan: 'solo' };
    await deliver('subscription.updated', { id: subscriptionId });
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'team');

    now = new Date('2026-11-29T21:58:10Z');
    subscription = { ...subscription, period: renewal };
    payments = [{ id: renewalId, plan: 'solo', period: renewal }];
    await worker.reconcileDue();
    [billing] = await ownBilling();
    assert.equal(billing?.plan, 'solo');
    assert.equal(billing.paymentId, renewalId);
    assert.equal(
      (await readShopUsage(db, shopId, renewal.endsAt)).plan,
      'free',
    );

    const earlier = await prepareSubscription(
      db,
      reader,
      requireTestValue(billing),
    );
    subscription = { ...subscription, status: 'canceled', period: null };
    await deliver('subscription.canceled', { id: subscriptionId });
    await assert.rejects(
      db.transaction((transaction) =>
        requireTestValue(earlier)(transaction, now),
      ),
      /Shop billing changed/,
    );
    const late = await deliver('subscription.activated', {
      id: subscriptionId,
      status: 'active',
    });
    await savePaddleEvent(db, late);
    assert.equal(await worker.processEvent(), false);
    [billing] = await ownBilling();
    assert.equal(billing?.plan, 'free');
    assert.equal(billing.providerStatus, 'canceled');
    const events = await db
      .select()
      .from(paddleEventInbox)
      .where(inArray(paddleEventInbox.eventId, eventIds));
    assert.equal(events.length, eventIds.length);
    assert.equal(
      events.every((event) => event.processedAt),
      true,
    );
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /temporarily unavailable/);
  } finally {
    await db
      .delete(paddleEventInbox)
      .where(inArray(paddleEventInbox.eventId, eventIds));
    await inboxTestLock`select pg_advisory_unlock(hashtext('test:paddle-event-inbox'))`;
    inboxTestLock.release();
    await sql.end();
  }
});
