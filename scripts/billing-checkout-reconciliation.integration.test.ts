import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import type { Logger, LogMeta } from '../src/lib/logger/types.js';
import type { PaddleReader as Reader } from '../src/modules/billing/paddleReader.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = 'pri_00000000000000000000000018';
process.env.PADDLE_SANDBOX_TEAM_PRICE_ID = 'pri_00000000000000000000000019';
process.env.BILLING_CHECKOUT_ENABLED = 'false';

const customerId = 'ctm_00000000000000000000000018';
const subscriptionId = 'sub_00000000000000000000000018';
const paymentId = 'txn_00000000000000000000000018';

test('pausing checkout still allows reconciliation and billing alerts', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { db, sql } = await import('../src/db/client.js');
  const {
    documentUsage,
    paddleCheckoutIntents,
    paddleEventInbox,
    shopBilling,
  } = await import('../src/db/schema/billing.js');
  const { shops, shopMembers, users } = await import(
    '../src/db/schema/identity.js'
  );
  const { reportBillingSignals } = await import(
    '../src/modules/billing/billingSignals.js'
  );
  const { CheckoutService, checkoutPurchasesEnabled, readCheckoutOptions } =
    await import('../src/modules/billing/checkout.js');
  const { prepareSubscription } = await import(
    '../src/modules/billing/paddleProjection.js'
  );
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );

  const dueAt = new Date('2026-11-01T00:00:00Z');
  const now = new Date('2026-11-30T12:00:00Z');
  const shopId = randomUUID();
  const userId = randomUUID();
  const stuckIntentId = randomUUID();
  const failedEventId = `evt_${randomUUID()}`;
  const abandonedDocumentId = randomUUID();
  const warnings: LogMeta[] = [];
  const log: Logger = {
    event: () => undefined,
    debug() {
      return undefined;
    },
    info() {
      return undefined;
    },
    error() {
      return undefined;
    },
    fatal() {
      return undefined;
    },
    warn(messageOrMeta: string | Error | LogMeta, meta?: string | LogMeta) {
      if (typeof messageOrMeta === 'string' || messageOrMeta instanceof Error) {
        warnings.push(typeof meta === 'object' ? meta : {});
      } else {
        warnings.push(messageOrMeta);
      }
    },
    child() {
      return this;
    },
  };
  const period = {
    startsAt: new Date('2026-11-01T00:00:00Z'),
    endsAt: new Date('2026-12-01T00:00:00Z'),
  };
  const reader: Reader = {
    getTransaction: () =>
      Promise.reject(
        new Error('The missed subscription is read from the subscription API'),
      ),
    getSubscription: () =>
      Promise.resolve({
        id: subscriptionId,
        customerId,
        status: 'active',
        plan: 'solo',
        period,
        cancellationAt: null,
      }),
    listRenewals: () =>
      Promise.resolve([{ id: paymentId, plan: 'solo', period }]),
    listRenewalFailures: () => Promise.resolve([]),
    listAdjustments: () => Promise.resolve([]),
    cancelSubscription: () =>
      Promise.reject(
        new Error('Reconciliation does not cancel a covered subscription'),
      ),
  };

  try {
    await db.insert(shops).values({
      countryCode: 'ES',
      id: shopId,
      name: 'Billing reconciliation shop',
      slug: shopId,
    });
    await db
      .insert(users)
      .values({ id: userId, email: `owner-${userId}@example.com` });
    await db.insert(shopMembers).values({ shopId, userId, role: 'owner' });

    assert.equal(checkoutPurchasesEnabled(), false);
    const config = {
      environment: 'sandbox' as const,
      clientToken: 'test_reconciliation',
      api: {
        customerForShop: () => Promise.resolve(customerId),
        createPurchase: () =>
          Promise.reject(
            new Error('Checkout was not supposed to reach Paddle'),
          ),
        getPurchase: () =>
          Promise.reject(
            new Error('Checkout was not supposed to reach Paddle'),
          ),
        recoverPurchase: () => Promise.resolve(undefined),
        cancelPurchase: () =>
          Promise.reject(
            new Error('Checkout was not supposed to reach Paddle'),
          ),
      },
    };
    const checkout = new CheckoutService(db, config);
    const actor = {
      user: {
        id: userId,
        email: `owner-${userId}@example.com`,
        fullName: null,
        avatarUrl: null,
      },
      shop: {
        id: shopId,
        name: 'Billing reconciliation shop',
        slug: shopId,
        currency: 'USD',
        timezone: 'UTC',
        countryCode: 'ES',
        storeAddress: null,
        targetProfitMargin: '0.00',
        hourlyLaborCost: '0.00',
        deliveryBaseFee: '0.00',
      },
      role: 'owner' as const,
      requestId: randomUUID(),
      traceId: randomUUID(),
      log,
    };
    await assert.rejects(
      checkout.begin(actor, 'solo'),
      (error: { code?: string }) =>
        error.code === 'BILLING_CHECKOUT_UNAVAILABLE',
    );
    assert.equal(
      (await readCheckoutOptions(db, shopId, config)).availablePlans.length,
      0,
    );
    process.env.BILLING_CHECKOUT_ENABLED = 'true';
    assert.deepEqual(
      (await readCheckoutOptions(db, shopId, config)).availablePlans,
      ['solo', 'team'],
    );
    process.env.BILLING_CHECKOUT_ENABLED = 'false';
    assert.equal(
      (await readCheckoutOptions(db, shopId, config)).availablePlans.length,
      0,
    );

    await db.insert(shopBilling).values({
      shopId,
      plan: 'free',
      environment: 'sandbox',
      customerId,
      subscriptionId,
      reconcileAt: dueAt,
    });
    const [billing] = await db
      .select()
      .from(shopBilling)
      .where(eq(shopBilling.shopId, shopId));
    const apply = await prepareSubscription(
      db,
      reader,
      requireTestValue(billing),
      now,
    );
    await db.transaction((transaction) =>
      requireTestValue(apply)(transaction, now),
    );
    const [reconciled] = await db
      .select()
      .from(shopBilling)
      .where(eq(shopBilling.shopId, shopId));
    assert.equal(reconciled?.plan, 'solo');
    assert.equal((await readShopUsage(db, shopId, now)).recipes.limit, 10);
    assert.equal(checkoutPurchasesEnabled(), false);

    await db.insert(paddleCheckoutIntents).values({
      id: stuckIntentId,
      shopId,
      ownerId: userId,
      environment: 'sandbox',
      priceId: 'pri_00000000000000000000000018',
      customerId,
      createAttemptedAt: new Date(now.getTime() - 20 * 60_000),
    });
    await db.insert(paddleEventInbox).values({
      environment: 'sandbox',
      eventId: failedEventId,
      eventType: 'transaction.completed',
      occurredAt: dueAt.toISOString(),
      payload: { id: paymentId },
      attempts: 2,
      availableAt: dueAt,
    });
    await db.insert(documentUsage).values({
      shopId,
      kind: 'recipe',
      documentId: abandonedDocumentId,
      leaseUntil: new Date(now.getTime() - 60_000),
    });
    const signals = await reportBillingSignals(db, log, now);
    assert.ok(signals.stuckIntentIds.includes(stuckIntentId));
    assert.ok(signals.failedEventIds.includes(failedEventId));
    assert.ok(signals.abandonedDocumentIds.includes(abandonedDocumentId));
    assert.ok(
      warnings.some((warning) => warning.event === 'billing_checkout_stuck'),
    );
    assert.ok(
      warnings.some((warning) => warning.event === 'billing_event_failed'),
    );
    assert.ok(
      warnings.some(
        (warning) => warning.event === 'billing_reservation_abandoned',
      ),
    );
  } finally {
    process.env.BILLING_CHECKOUT_ENABLED = 'false';
    await db
      .delete(paddleEventInbox)
      .where(eq(paddleEventInbox.eventId, failedEventId));
    await db.delete(shops).where(eq(shops.id, shopId));
    await db.delete(users).where(eq(users.id, userId));
    await sql.end();
  }
});
