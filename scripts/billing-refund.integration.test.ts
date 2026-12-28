import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { asyncTestResult } from './support/asyncTestResult.js';
import { readBillingRequestJson } from './support/billingTestHttp.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

if (!process.env.PADDLE_SANDBOX_SOLO_PRICE_ID) {
  process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = 'pri_00000000000000000000000021';
}

const customerId = 'ctm_00000000000000000000000021';
const subscriptionId = 'sub_00000000000000000000000021';
const earlierId = 'txn_00000000000000000000000021';
const currentId = 'txn_00000000000000000000000022';
const historicalId = 'adj_00000000000000000000000021';
const pendingId = 'adj_00000000000000000000000022';
const partialId = 'adj_00000000000000000000000023';
const rejectedId = 'adj_00000000000000000000000024';
const key = 'pdl_sdbx_apikey_refunds';

test('approved full refunds end the current entitlement and retry cancellation', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { db, sql } = await import('../src/db/client.js');
  const { paddleAdjustments, paddleEventInbox, shopBilling } = await import(
    '../src/db/schema/billing.js'
  );
  const { recipes } = await import('../src/db/schema/catalog.js');
  const { shops } = await import('../src/db/schema/identity.js');
  const { createPaddleReader } = await import(
    '../src/modules/billing/paddleReader.js'
  );
  const { savePaddleEvent } = await import(
    '../src/modules/billing/paddleInbox.js'
  );
  const { PaddleBillingWorker } = await import(
    '../src/modules/billing/paddleWorker.js'
  );
  const { paddlePriceForPlan } = await import(
    '../src/modules/billing/paddlePrices.js'
  );
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const priceId = paddlePriceForPlan('sandbox', 'solo');
  assert.ok(
    priceId,
    'sandbox Solo price was not configured before the Paddle reader loaded',
  );

  const earlierPeriod = {
    starts_at: '2026-10-01T00:00:00Z',
    ends_at: '2026-11-01T00:00:00Z',
  };
  const currentPeriod = {
    starts_at: earlierPeriod.ends_at,
    ends_at: '2026-12-01T00:00:00Z',
  };
  const items = [{ price: { id: priceId }, quantity: 1 }];
  const now = new Date('2026-11-15T00:00:00Z');
  let status = 'active';
  let period: typeof currentPeriod | null = currentPeriod;
  let cancels = 0;
  const adjustments: Record<string, unknown>[] = [];
  const renewals = [earlierId, currentId].map((id, index) => ({
    id,
    subscription_id: subscriptionId,
    customer_id: customerId,
    status: 'completed',
    origin: 'subscription_recurring',
    items,
    billing_period: index === 0 ? earlierPeriod : currentPeriod,
  }));
  const subscription = () => ({
    id: subscriptionId,
    customer_id: customerId,
    status,
    items,
    current_billing_period: period,
    scheduled_change: null,
  });
  const adjustment = (
    id: string,
    transactionId: string,
    adjustmentStatus: string,
    type: 'full' | 'partial',
  ) => ({
    id,
    action: 'refund',
    type,
    status: adjustmentStatus,
    transaction_id: transactionId,
    subscription_id: subscriptionId,
    customer_id: customerId,
    updated_at: now.toISOString(),
  });

  t.mock.method(
    globalThis,
    'fetch',
    (input: URL | string, init?: RequestInit) =>
      asyncTestResult(() => {
        const url = new URL(input);
        assert.equal(url.origin, 'https://sandbox-api.paddle.com');
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          `Bearer ${key}`,
        );
        if (url.pathname === '/adjustments')
          return Response.json({ data: adjustments });
        if (url.pathname === '/transactions') {
          return Response.json({
            data:
              url.searchParams.get('status') === 'completed' ? renewals : [],
          });
        }
        if (url.pathname === `/subscriptions/${subscriptionId}/cancel`) {
          cancels += 1;
          const body = readBillingRequestJson(init?.body);
          assert.equal(
            readTestResponseField(body, 'effective_from'),
            'immediately',
          );
          if (cancels === 1)
            return Response.json(
              { error: { code: 'conflict' } },
              { status: 409 },
            );
          status = 'canceled';
          period = null;
          return Response.json({ data: subscription() });
        }
        assert.equal(url.pathname, `/subscriptions/${subscriptionId}`);
        assert.equal(init?.method ?? 'GET', 'GET');
        return Response.json({ data: subscription() });
      }),
  );

  const shopId = randomUUID();
  const events: string[] = [];
  const errors: unknown[] = [];
  const worker = new PaddleBillingWorker(
    db,
    'sandbox',
    createPaddleReader('sandbox', key),
    (_context, error) => errors.push(error),
    () => now,
  );
  const billing = async () =>
    (
      await db.select().from(shopBilling).where(eq(shopBilling.shopId, shopId))
    )[0];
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
    events.push(event.eventId);
    await savePaddleEvent(db, event);
    await sql`update paddle_event_inbox set available_at = ${now.toISOString()} where event_id = ${event.eventId}`;
    assert.equal(await worker.processEvent(), true);
    return event.eventId;
  };

  const testLock = await sql.reserve();
  try {
    await testLock`select pg_advisory_lock(hashtext('test:paddle-event-inbox'))`;
    await db.insert(shops).values({
      countryCode: 'ES',
      id: shopId,
      name: 'Refunded shop',
      slug: shopId,
    });
    await db.insert(recipes).values({ shopId, name: 'Kept recipe' });
    await db.insert(shopBilling).values({
      shopId,
      environment: 'sandbox',
      customerId,
      subscriptionId,
      providerStatus: 'active',
      plan: 'solo',
      paymentId: currentId,
      paidPlan: 'solo',
      paidFrom: new Date(currentPeriod.starts_at),
      paidThrough: new Date(currentPeriod.ends_at),
      accessUntil: new Date(currentPeriod.ends_at),
    });

    adjustments.push(adjustment(historicalId, earlierId, 'approved', 'full'));
    await deliver('adjustment.created', {
      id: historicalId,
      subscription_id: subscriptionId,
      status: 'approved',
    });
    assert.equal((await billing())?.plan, 'solo');
    assert.equal((await billing())?.paymentId, currentId);
    assert.equal(cancels, 0);
    assert.equal((await readShopUsage(db, shopId, now)).recipes.used, 1);

    adjustments.push(
      adjustment(pendingId, currentId, 'pending_approval', 'full'),
    );
    await deliver('adjustment.created', {
      id: pendingId,
      subscription_id: subscriptionId,
      status: 'pending_approval',
    });
    adjustments.push(adjustment(partialId, currentId, 'approved', 'partial'));
    await deliver('adjustment.created', {
      id: partialId,
      subscription_id: subscriptionId,
      status: 'approved',
    });
    adjustments.push(adjustment(rejectedId, currentId, 'rejected', 'full'));
    await deliver('adjustment.updated', {
      id: rejectedId,
      subscription_id: subscriptionId,
      status: 'rejected',
    });
    assert.equal((await billing())?.plan, 'solo');
    assert.equal((await readShopUsage(db, shopId, now)).receipts.limit, 25);
    assert.equal(cancels, 0);

    adjustments[1] = adjustment(pendingId, currentId, 'approved', 'full');
    const retryId = await deliver('adjustment.updated', {
      id: pendingId,
      subscription_id: subscriptionId,
      status: 'approved',
    });
    assert.equal((await billing())?.plan, 'free');
    assert.equal((await billing())?.providerStatus, 'active');
    assert.ok((await billing())?.refundCancelAt);
    assert.equal(cancels, 1);
    assert.equal(errors.length, 1);
    assert.equal((await readShopUsage(db, shopId, now)).recipes.limit, 5);
    assert.equal((await readShopUsage(db, shopId, now)).recipes.used, 1);
    const [approved] = await db
      .select()
      .from(paddleAdjustments)
      .where(eq(paddleAdjustments.id, pendingId));
    assert.equal(approved?.status, 'approved');
    assert.equal(approved.transactionId, currentId);

    await sql`update paddle_event_inbox set available_at = ${now.toISOString()} where event_id = ${retryId}`;
    assert.equal(await worker.processEvent(), true);
    assert.equal(cancels, 2);
    assert.equal(errors.length, 1);
    assert.equal((await billing())?.providerStatus, 'canceled');
    assert.equal((await billing())?.refundCancelAt, null);
    assert.equal((await billing())?.plan, 'free');
    assert.equal(
      (await db.select().from(shops).where(eq(shops.id, shopId)))[0]?.name,
      'Refunded shop',
    );

    await deliver('adjustment.updated', {
      id: pendingId,
      subscription_id: subscriptionId,
      status: 'pending_approval',
    });
    assert.equal(cancels, 2);
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'free');
    assert.equal((await readShopUsage(db, shopId, now)).recipes.used, 1);
  } finally {
    await db
      .delete(paddleAdjustments)
      .where(eq(paddleAdjustments.subscriptionId, subscriptionId));
    await db
      .delete(paddleEventInbox)
      .where(inArray(paddleEventInbox.eventId, events));
    await db.delete(shops).where(eq(shops.id, shopId));
    await testLock`select pg_advisory_unlock(hashtext('test:paddle-event-inbox'))`;
    testLock.release();
    await sql.end();
  }
});
