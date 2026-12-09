import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { and, eq } from 'drizzle-orm';
import type { Logger } from '../src/lib/logger/types.js';

process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = 'pri_00000000000000000000000018';
process.env.PADDLE_SANDBOX_TEAM_PRICE_ID = 'pri_00000000000000000000000019';
process.env.BILLING_CHECKOUT_ENABLED = 'false';

const customerId = 'ctm_00000000000000000000000018';
const subscriptionId = 'sub_00000000000000000000000018';
const paymentId = 'txn_00000000000000000000000018';

test('activation is idempotent and checkout can stop without blocking a missed billing event', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { db, sql } = await import('../src/db/client.js');
  const { documentUsage, paddleCheckoutIntents, paddleEventInbox, shopBilling } = await import('../src/db/schema/billing.js');
  const { recipes } = await import('../src/db/schema/catalog.js');
  const { shops, shopMembers, users } = await import('../src/db/schema/identity.js');
  const { mediaUploads } = await import('../src/db/schema/uploads.js');
  const { activateBilling } = await import('../src/modules/billing/activation.js');
  const { reportBillingSignals } = await import('../src/modules/billing/billingSignals.js');
  const { CheckoutService, checkoutPurchasesEnabled, readCheckoutOptions } = await import('../src/modules/billing/checkout.js');
  const { prepareSubscription } = await import('../src/modules/billing/paddleProjection.js');
  const { readShopUsage } = await import('../src/modules/billing/usage.persistence.js');
  const { settleUploadUsage } = await import('../src/modules/billing/quota.persistence.js');
  type Reader = import('../src/modules/billing/paddleReader.js').PaddleReader;

  const cutoff = new Date('2026-11-01T00:00:00Z');
  const later = new Date('2026-11-20T00:00:00Z');
  const now = new Date('2026-11-30T12:00:00Z');
  const shopId = randomUUID();
  const userId = randomUUID();
  const recipeIds = Array.from({ length: 6 }, () => randomUUID());
  const archivedId = randomUUID();
  const addedAfterId = randomUUID();
  const recipeUploadId = randomUUID();
  const secondRecipeUploadId = randomUUID();
  const receiptUploadId = randomUUID();
  const stuckIntentId = randomUUID();
  const failedEventId = `evt_${randomUUID()}`;
  const abandonedDocumentId = randomUUID();
  const source = (name: string) => ({
    sourceId: randomUUID(), storagePath: `${shopId}/${name}`, contentType: 'image/jpeg',
    byteSize: 2, originalFilename: name,
  });
  const warnings: Array<Record<string, unknown>> = [];
  const log = {
    debug() {}, info() {}, error() {}, fatal() {},
    warn(messageOrMeta: string | Record<string, unknown>, meta?: Record<string, unknown>) {
      if (typeof messageOrMeta === 'string') warnings.push(meta ?? {});
      else warnings.push(messageOrMeta);
    },
    child() { return this; },
  } as unknown as Logger;
  const period = { startsAt: new Date('2026-11-01T00:00:00Z'), endsAt: new Date('2026-12-01T00:00:00Z') };
  const reader: Reader = {
    getTransaction: async () => {
      throw new Error('The missed subscription is read from the subscription API');
    },
    getSubscription: async () => ({
      id: subscriptionId, customerId, status: 'active', plan: 'solo', period, cancellationAt: null,
    }),
    listRenewals: async () => [{ id: paymentId, plan: 'solo', period }],
    listRenewalFailures: async () => [],
    listAdjustments: async () => [],
    cancelSubscription: async () => {
      throw new Error('Reconciliation does not cancel a covered subscription');
    },
  };
  const usageRows = () => db.select().from(documentUsage).where(eq(documentUsage.shopId, shopId));

  try {
    await db.insert(shops).values({ countryCode: 'ES', id: shopId, name: 'Activation shop', slug: shopId });
    await db.insert(users).values({ id: userId, email: `owner-${userId}@example.com` });
    await db.insert(shopMembers).values({ shopId, userId, role: 'owner' });
    await db.insert(recipes).values([
      ...recipeIds.map((id, index) => ({
        id, shopId, name: `Saved recipe ${index}`, status: 'verified' as const, createdAt: cutoff,
      })),
      { id: archivedId, shopId, name: 'Archived recipe', status: 'verified' as const, isActive: false, createdAt: cutoff },
    ]);
    await db.insert(mediaUploads).values([
      { id: recipeUploadId, shopId, kind: 'recipe', sources: [source('recipe.jpg')], createdAt: cutoff },
      { id: secondRecipeUploadId, shopId, kind: 'recipe', sources: [source('second-recipe.jpg')], createdAt: cutoff },
      { id: receiptUploadId, shopId, kind: 'receipt', sources: [source('receipt.jpg')], createdAt: cutoff },
    ]);

    const firstCutoff = await activateBilling(db, cutoff);
    const firstHolds = (await usageRows()).filter((row) => row.leaseUntil);
    await db.insert(recipes).values({
      id: addedAfterId, shopId, name: 'Added after activation', status: 'verified', createdAt: later,
    });
    const secondCutoff = await activateBilling(db, later);
    const secondHolds = (await usageRows()).filter((row) => row.leaseUntil);
    const inventory = await usageRows();
    const usage = await readShopUsage(db, shopId, now);
    const [storedRecipes] = await sql<{ count: number }[]>`
      select count(*)::int as count from recipes where shop_id = ${shopId} and is_active`;

    assert.equal(firstCutoff.toISOString(), cutoff.toISOString());
    assert.equal(secondCutoff.toISOString(), cutoff.toISOString());
    assert.equal(storedRecipes?.count, 7);
    assert.equal(usage.recipes.used, 7);
    assert.equal(usage.recipes.limit, 5);
    assert.equal(usage.receipts.used, 0);
    assert.equal(inventory.filter((row) => row.kind === 'recipe' && row.committedAt).length, 6);
    assert.equal(inventory.some((row) => row.documentId === archivedId), false);
    assert.equal(inventory.some((row) => row.documentId === addedAfterId), false);
    assert.equal(inventory.filter((row) => row.kind === 'receipt').length, 0);
    assert.deepEqual(firstHolds.map((row) => row.leaseToken).sort(), secondHolds.map((row) => row.leaseToken).sort());
    assert.equal(secondHolds.length, 2);
    const [legacyReceipt] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, receiptUploadId));
    await assert.rejects(db.transaction(transaction => settleUploadUsage(transaction, legacyReceipt!, randomUUID(), now)),
      /Upload reservation could not be settled/);
    assert.equal((await usageRows()).filter((row) => row.kind === 'receipt').length, 0);

    assert.equal(checkoutPurchasesEnabled(), false);
    const config = {
      environment: 'sandbox' as const, clientToken: 'test_activation',
      api: {
        customerForShop: async () => customerId,
        createPurchase: async () => { throw new Error('Checkout was not supposed to reach Paddle'); },
        getPurchase: async () => { throw new Error('Checkout was not supposed to reach Paddle'); },
        recoverPurchase: async () => undefined,
        cancelPurchase: async () => { throw new Error('Checkout was not supposed to reach Paddle'); },
      },
    };
    const checkout = new CheckoutService(db, config);
    const actor = {
      user: { id: userId, email: `owner-${userId}@example.com`, fullName: null, avatarUrl: null },
      shop: {
        id: shopId, name: 'Activation shop', slug: shopId, currency: 'USD', timezone: 'UTC',
        countryCode: 'ES', storeAddress: null, targetProfitMargin: '0.00', hourlyLaborCost: '0.00',
        deliveryBaseFee: '0.00',
      },
      role: 'owner' as const, requestId: randomUUID(), traceId: randomUUID(), log,
    };
    await assert.rejects(checkout.begin(actor, 'solo'), (error: { code?: string }) => error.code === 'BILLING_CHECKOUT_UNAVAILABLE');
    assert.equal((await readCheckoutOptions(db, shopId, config)).availablePlans.length, 0);
    process.env.BILLING_CHECKOUT_ENABLED = 'true';
    assert.deepEqual((await readCheckoutOptions(db, shopId, config)).availablePlans, ['solo', 'team']);
    process.env.BILLING_CHECKOUT_ENABLED = 'false';
    assert.equal((await readCheckoutOptions(db, shopId, config)).availablePlans.length, 0);

    await db.insert(shopBilling).values({
      shopId, plan: 'free', environment: 'sandbox', customerId, subscriptionId, reconcileAt: cutoff,
    });
    const [billing] = await db.select().from(shopBilling).where(eq(shopBilling.shopId, shopId));
    const apply = await prepareSubscription(db, reader, billing!, now);
    await db.transaction((transaction) => apply!(transaction, now));
    const [reconciled] = await db.select().from(shopBilling).where(eq(shopBilling.shopId, shopId));
    assert.equal(reconciled?.plan, 'solo');
    assert.equal((await readShopUsage(db, shopId, now)).recipes.limit, 10);
    assert.equal(checkoutPurchasesEnabled(), false);

    await db.insert(paddleCheckoutIntents).values({
      id: stuckIntentId, shopId, ownerId: userId, environment: 'sandbox',
      priceId: 'pri_00000000000000000000000018', customerId,
      createAttemptedAt: new Date(now.getTime() - 20 * 60_000),
    });
    await db.insert(paddleEventInbox).values({
      environment: 'sandbox', eventId: failedEventId, eventType: 'transaction.completed',
      occurredAt: cutoff.toISOString(), payload: { id: paymentId }, attempts: 2, availableAt: cutoff,
    });
    await db.insert(documentUsage).values({
      shopId, kind: 'recipe', documentId: abandonedDocumentId,
      leaseUntil: new Date(now.getTime() - 60_000),
    });
    const signals = await reportBillingSignals(db, log, now);
    assert.ok(signals.stuckIntentIds.includes(stuckIntentId));
    assert.ok(signals.failedEventIds.includes(failedEventId));
    assert.ok(signals.abandonedDocumentIds.includes(abandonedDocumentId));
    assert.ok(warnings.some((warning) => warning.event === 'billing_checkout_stuck'));
    assert.ok(warnings.some((warning) => warning.event === 'billing_event_failed'));
    assert.ok(warnings.some((warning) => warning.event === 'billing_reservation_abandoned'));
    assert.equal((await db.select().from(recipes).where(and(eq(recipes.shopId, shopId), eq(recipes.isActive, true)))).length, 7);
  } finally {
    process.env.BILLING_CHECKOUT_ENABLED = 'false';
    await db.delete(paddleEventInbox).where(eq(paddleEventInbox.eventId, failedEventId));
    await db.delete(shops).where(eq(shops.id, shopId));
    await db.delete(users).where(eq(users.id, userId));
    await sql`delete from billing_rollout`;
    await sql.end();
  }
});
