import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { asyncTestResult } from './support/asyncTestResult.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const customerId = 'ctm_00000000000000000000000015';
const subscriptionId = 'sub_00000000000000000000000015';
const firstPaymentId = 'txn_00000000000000000000000014';
const renewalId = 'txn_00000000000000000000000015';
const priceId = 'pri_00000000000000000000000015';
const key = 'pdl_sdbx_apikey_fixture';
process.env.PADDLE_SANDBOX_API_KEY = key;
process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = priceId;

test('verified renewal failure keeps paid access for seven days and completed renewal restores it', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { db, sql } = await import('../src/db/client.js');
  const { shopBilling, paddleEventInbox } = await import(
    '../src/db/schema/billing.js'
  );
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
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const { readPortalOptions } = await import(
    '../src/modules/billing/portal.js'
  );

  const originalPeriod = {
    starts_at: '2026-11-01T00:00:00Z',
    ends_at: '2026-12-01T00:00:00Z',
  };
  const renewalPeriod = {
    starts_at: originalPeriod.ends_at,
    ends_at: '2027-01-01T00:00:00Z',
  };
  const firstFailure = '2026-12-01T00:00:02Z';
  const retry = '2026-12-02T00:00:02Z';
  const deadline = new Date('2026-12-08T00:00:02Z');
  const items = [{ price: { id: priceId }, quantity: 1 }];
  const renewal = {
    id: renewalId,
    subscription_id: subscriptionId,
    customer_id: customerId,
    items,
    origin: 'subscription_recurring',
    collection_mode: 'automatic',
    currency_code: 'USD',
    billing_period: renewalPeriod,
  };
  const failure = {
    ...renewal,
    status: 'past_due',
    payments: [{ status: 'error', created_at: firstFailure }],
  };
  let overdue = [
    { ...failure, origin: 'subscription_update' },
    { ...failure, customer_id: 'ctm_00000000000000000000000099' },
    {
      ...failure,
      payments: [{ status: 'authorized', created_at: firstFailure }],
    },
  ];
  let completed: unknown[] = [];
  let status = 'past_due';
  let now = new Date('2026-12-02T01:00:00Z');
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
        if (url.pathname === '/adjustments') return Response.json({ data: [] });
        if (url.pathname === `/subscriptions/${subscriptionId}`) {
          return Response.json({
            data: {
              id: subscriptionId,
              customer_id: customerId,
              status,
              items,
              scheduled_change: null,
              current_billing_period:
                status === 'active' ? renewalPeriod : originalPeriod,
            },
          });
        }
        assert.equal(url.pathname, '/transactions');
        assert.equal(url.searchParams.get('subscription_id'), subscriptionId);
        assert.equal(url.searchParams.get('origin'), 'subscription_recurring');
        return Response.json({
          data:
            url.searchParams.get('status') === 'past_due' ? overdue : completed,
        });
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
  const readBilling = async () =>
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
    assert.deepEqual(errors, []);
  };

  const testLock = await sql.reserve();
  try {
    await testLock`select pg_advisory_lock(hashtext('test:paddle-event-inbox'))`;
    await db.insert(shops).values({
      countryCode: 'ES',
      id: shopId,
      name: 'Renewal recovery',
      slug: shopId,
    });
    await db.insert(shopBilling).values({
      shopId,
      environment: 'sandbox',
      customerId,
      subscriptionId,
      providerStatus: 'active',
      plan: 'solo',
      paymentId: firstPaymentId,
      paidPlan: 'solo',
      paidFrom: new Date(originalPeriod.starts_at),
      paidThrough: new Date(originalPeriod.ends_at),
      accessUntil: new Date(originalPeriod.ends_at),
    });

    await deliver('transaction.payment_failed', failure);
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'free');
    assert.equal(
      (await readPortalOptions(db, shopId, now))?.paymentReviewAt,
      null,
    );

    overdue.push({
      ...failure,
      payments: [{ status: 'error', created_at: retry }, ...failure.payments],
    });
    await deliver('transaction.past_due', renewal);
    assert.equal((await readBilling())?.renewalFailureId, renewalId);
    assert.deepEqual(
      (await readPortalOptions(db, shopId, now))?.paymentReviewAt,
      deadline,
    );

    overdue = [
      { ...failure, payments: [{ status: 'error', created_at: retry }] },
    ];
    await deliver('transaction.payment_failed', renewal);
    assert.deepEqual((await readBilling())?.accessUntil, deadline);
    assert.equal(
      (await readShopUsage(db, shopId, new Date(+deadline - 1))).receipts.limit,
      25,
    );
    assert.equal(
      (await readShopUsage(db, shopId, deadline)).receipts.limit,
      10,
    );
    assert.deepEqual(
      (await readPortalOptions(db, shopId, deadline))?.paymentReviewAt,
      deadline,
    );

    now = new Date(+deadline + 1000);
    status = 'active';
    await deliver('transaction.completed', renewal);
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'free');
    completed = [{ ...renewal, status: 'completed' }];
    await deliver('transaction.completed', renewal);
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'solo');
    assert.equal((await readBilling())?.paymentId, renewalId);
    assert.equal(
      (await readPortalOptions(db, shopId, now))?.paymentReviewAt,
      null,
    );

    status = 'canceled';
    await deliver('subscription.canceled', { id: subscriptionId });
    status = 'active';
    await deliver('transaction.completed', renewal);
    assert.equal((await readBilling())?.providerStatus, 'canceled');
    assert.equal((await readShopUsage(db, shopId, now)).plan, 'free');
  } finally {
    await db
      .delete(paddleEventInbox)
      .where(inArray(paddleEventInbox.eventId, events));
    await db.delete(shops).where(eq(shops.id, shopId));
    await testLock`select pg_advisory_unlock(hashtext('test:paddle-event-inbox'))`;
    testLock.release();
    await sql.end();
  }
});
