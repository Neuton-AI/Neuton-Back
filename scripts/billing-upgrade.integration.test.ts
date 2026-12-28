import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import {
  billingCookiePairs,
  billingResponseString,
  readBillingRequestJson,
} from './support/billingTestHttp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const origin = 'https://app.example.test';
// Use the mocked live host so the sandbox workers in other tests cannot claim this fixture.
const environment = 'live';
const apiKey = 'pdl_live_apikey_fixture';
const solo = 'pri_00000000000000000000000001';
const team = 'pri_00000000000000000000000002';
const customer = 'ctm_00000000000000000000000001';
const subscription = 'sub_00000000000000000000000001';
const purchase = 'txn_00000000000000000000000001';
const payment = 'txn_00000000000000000000000002';
Object.assign(process.env, {
  APP_ORIGIN: origin,
  PADDLE_CHECKOUT_ENVIRONMENT: environment,
  PADDLE_LIVE_API_KEY: apiKey,
  PADDLE_LIVE_SOLO_PRICE_ID: solo,
  PADDLE_LIVE_TEAM_PRICE_ID: team,
});

test('requires a fresh owner quote, retains Solo after decline or lost response, and only projects completed payment once', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { buildApp } = await import('../src/app.js');
  const { db, sql } = await import('../src/db/client.js');
  const { PaddleBillingWorker } = await import(
    '../src/modules/billing/paddleWorker.js'
  );
  const { createPaddleReader } = await import(
    '../src/modules/billing/paddleReader.js'
  );
  const { readShopUsage, receiptPeriod } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const now = new Date();
  const start = new Date(+now - 86_400_000).toISOString();
  const end = new Date(+now + 86_400_000).toISOString();
  const period = { starts_at: start, ends_at: end };
  const shop = randomUUID();
  const otherShop = randomUUID();
  let price = solo;
  let amount = '5510';
  let writes = 0;
  let paymentState = 'billed';
  let reference: string;
  const original = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (url: URL, options?: RequestInit) => {
      if (!(url instanceof URL) || url.hostname !== 'api.paddle.com')
        return original(url, options);
      const response = (data: unknown) => Response.json({ data });
      if (url.pathname === '/adjustments') return response([]);
      if (url.pathname === '/transactions') {
        if (url.searchParams.get('origin') === 'subscription_recurring')
          return response([]);
        assert.equal(url.searchParams.get('origin'), 'subscription_update');
        assert.equal(url.searchParams.get('subscription_id'), subscription);
        return Response.json({
          data: [
            {
              id: payment,
              origin: 'subscription_update',
              status: paymentState,
              currency_code: 'USD',
              subscription_id: subscription,
              customer_id: customer,
              custom_data: { neuton_upgrade: reference },
              items: [
                { price: { id: team }, quantity: 1 },
                { price: { id: solo }, quantity: -1 },
              ],
              billing_period: period,
            },
          ],
          meta: { pagination: { has_more: false } },
        });
      }
      if (options?.method === 'PATCH') {
        const body = readBillingRequestJson(options.body);
        assert.equal(
          readTestResponseField(body, 'on_payment_failure'),
          'prevent_change',
        );
        assert.equal(
          readTestResponseField(body, 'proration_billing_mode'),
          'prorated_immediately',
        );
        assert.deepEqual(readTestResponseField(body, 'items'), [
          { price_id: team, quantity: 1 },
        ]);
        assert.equal(
          readTestResponseField(body, 'custom_data', 'fixture'),
          'keep',
        );
        if (url.pathname.endsWith('/preview')) {
          const totals = (total: string) => ({
            balance: total,
            grand_total: total,
            currency_code: 'USD',
          });
          return response({
            customer_id: customer,
            immediate_transaction: { details: { totals: totals(amount) } },
            next_transaction: { details: { totals: totals('9253') } },
            recurring_transaction_details: { totals: totals('9253') },
          });
        }
        writes++;
        if (writes === 1)
          return Response.json(
            { error: { code: 'subscription_payment_declined' } },
            { status: 422 },
          );
        reference = billingResponseString(
          body,
          'custom_data',
          'neuton_upgrade',
        );
        price = team;
        throw new TypeError('lost response after accepting the upgrade');
      }
      assert.equal(url.pathname, `/subscriptions/${subscription}`);
      return response({
        id: subscription,
        customer_id: customer,
        status: 'active',
        collection_mode: 'automatic',
        items: [{ price: { id: price }, quantity: 1 }],
        currency_code: 'USD',
        current_billing_period: period,
        scheduled_change: null,
        custom_data: { fixture: 'keep' },
      });
    },
  );

  const app = await buildApp({ logger: false });
  const workerLock = await sql.reserve();
  try {
    await workerLock`select pg_advisory_lock(hashtext('test:paddle-live-reconciliation'))`;
    const api = request(app.getHttpServer());
    const proof = await api
      .post('/api/v1/auth/csrf')
      .set('Origin', origin)
      .expect(200);
    const [context] = billingCookiePairs(proof.headers['set-cookie']);
    const signup = await api
      .post('/api/v1/auth/signup')
      .set({
        Origin: origin,
        Cookie: requireTestValue(context),
        'X-CSRF-Token': billingResponseString(proof.body, 'token'),
      })
      .send({
        email: `${shop}@example.test`,
        fullName: 'Upgrade fixture',
        password: 'testpass10',
      })
      .expect(201);
    const cookie = billingCookiePairs(signup.headers['set-cookie']).join('; ');
    const userId = billingResponseString(signup.body, 'user', 'id');
    const csrf = await api
      .post('/api/v1/auth/csrf')
      .set({ Origin: origin, Cookie: cookie })
      .expect(200);
    const headers = {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': billingResponseString(csrf.body, 'token'),
    };
    await sql`insert into shops (country_code, id, name, slug) values ('ES', ${shop}, 'First', ${shop}), ('ES', ${otherShop}, 'Other', ${otherShop})`;
    await sql`insert into shop_members (shop_id, user_id, role) values (${shop}, ${userId}, 'admin'), (${otherShop}, ${userId}, 'owner')`;
    await sql`insert into shop_billing
      (shop_id, plan, environment, customer_id, subscription_id, provider_status, payment_id, paid_plan, paid_from, paid_through, access_until)
      values (${shop}, 'solo', ${environment}, ${customer}, ${subscription}, 'active', ${purchase}, 'solo', ${start}, ${end}, ${end})`;
    const receipt = await receiptPeriod(db, shop, now);
    await sql`insert into receipt_usage_periods values (${shop}, ${receipt.startsAt}, ${receipt.endsAt}, ${receipt.timezone})`;
    await sql`insert into document_usage (shop_id, kind, document_id, period_start, committed_at)
      values (${shop}, 'receipt', ${randomUUID()}, ${receipt.startsAt}, ${now.toISOString()})`;
    const preview = () =>
      api
        .post('/api/v1/billing/upgrade/preview')
        .set({ ...headers, 'x-shop-id': shop })
        .send({});
    const confirm = (id: string, target = shop) =>
      api
        .post('/api/v1/billing/upgrade')
        .set({ ...headers, 'x-shop-id': target })
        .send({ id });
    await preview().expect(403);
    await sql`update shop_members set role = 'owner' where shop_id = ${shop} and user_id = ${userId}`;

    const stale = await preview()
      .expect(200)
      .expect('Cache-Control', 'no-store');
    const staleId = billingResponseString(stale.body, 'id');
    await confirm(staleId, otherShop).expect(409);
    amount = '5509';
    await confirm(staleId).expect(409);
    assert.equal(writes, 0);
    const declined = await preview().expect(200);
    const declinedId = billingResponseString(declined.body, 'id');
    await confirm(staleId).expect(409);
    assert.equal(
      readTestResponseField(
        (await confirm(declinedId).expect(200)).body,
        'status',
      ),
      'declined',
    );
    assert.equal(
      readTestResponseField(
        (await confirm(declinedId).expect(200)).body,
        'status',
      ),
      'declined',
    );
    assert.equal((await readShopUsage(db, shop, new Date())).plan, 'solo');
    assert.equal(writes, 1);

    const uncertain = await preview().expect(200);
    const uncertainId = billingResponseString(uncertain.body, 'id');
    const first = confirm(uncertainId).expect(200);
    const second = confirm(uncertainId).expect(200);
    const attempts = await Promise.all([first, second]);
    assert.ok(
      attempts.every(
        ({ body }) => readTestResponseField(body, 'status') === 'confirming',
      ),
    );
    assert.equal(writes, 2);
    await preview().expect(409);
    const read = createPaddleReader(environment, apiKey);
    const errors: unknown[] = [];
    const worker = new PaddleBillingWorker(
      db,
      environment,
      read,
      (_context, error) => errors.push(error),
    );
    await sql`update shop_billing set reconcile_at = now() - interval '1 second' where shop_id = ${shop}`;
    await worker.reconcileDue();
    assert.deepEqual(errors, []);
    assert.equal((await readShopUsage(db, shop, new Date())).plan, 'solo');

    paymentState = 'completed';
    await sql`update shop_billing set reconcile_at = now() - interval '1 second' where shop_id = ${shop}`;
    await worker.reconcileDue();
    assert.deepEqual(errors, []);
    const effective = await readShopUsage(db, shop, new Date());
    assert.equal(effective.plan, 'team');
    assert.equal(effective.receipts.used, 1);
    assert.equal(effective.receipts.limit, 100);
    assert.equal(effective.recipes.limit, 200);
    assert.equal(
      (
        await sql`select payment_id from shop_billing where shop_id = ${shop}`
      )[0]?.payment_id,
      payment,
    );
    assert.equal(
      readTestResponseField(
        (await confirm(uncertainId).expect(200)).body,
        'status',
      ),
      'completed',
    );
    assert.equal(writes, 2);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
    await sql`delete from shops where id in (${shop}, ${otherShop})`;
    await workerLock`select pg_advisory_unlock(hashtext('test:paddle-live-reconciliation'))`;
    workerLock.release();
    await sql.end();
  }
});
