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
const firstCustomer = 'ctm_00000000000000000000000001';
const secondCustomer = 'ctm_00000000000000000000000002';
const firstSubscription = 'sub_00000000000000000000000001';
const secondSubscription = 'sub_00000000000000000000000002';
process.env.APP_ORIGIN = origin;
process.env.PADDLE_SANDBOX_API_KEY = 'pdl_sdbx_apikey_fixture';
process.env.PADDLE_CHECKOUT_ENVIRONMENT = '';

test('portal issues fresh sessions for the selected shop and rejects unauthorized or mismatched access', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { sql } = await import('../src/db/client.js');
  const { buildApp } = await import('../src/app.js');
  const shopId = randomUUID();
  const secondShop = randomUUID();
  const unrelatedShop = randomUUID();
  const boundary = new Date(Date.now() + 86_400_000).toISOString();
  const calls: string[] = [];
  let portalHost = 'sandbox-customer-portal.paddle.com';
  let mismatch = false;
  let duringProviderCall: (() => Promise<void>) | undefined;
  const originalFetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (url: URL, options?: RequestInit) => {
      if (!(url instanceof URL) || url.hostname !== 'sandbox-api.paddle.com')
        return originalFetch(url, options);
      assert.equal(options?.method, 'POST');
      const customer = requireTestValue(url.pathname.split('/')[2]);
      assert.equal(url.pathname, `/customers/${customer}/portal-sessions`);
      assert.ok([firstCustomer, secondCustomer].includes(customer));
      const subscription =
        customer === firstCustomer ? firstSubscription : secondSubscription;
      assert.deepEqual(readBillingRequestJson(options.body), {
        subscription_ids: [subscription],
      });
      calls.push(customer);
      await duringProviderCall?.();
      const link = `https://${portalHost}/fixture?token=${customer}-${calls.length}`;
      return Response.json(
        {
          data: {
            customer_id: mismatch ? secondCustomer : customer,
            urls: {
              general: { overview: link },
              subscriptions: [
                {
                  id: subscription,
                  update_subscription_payment_method: `${link}&action=update`,
                },
              ],
            },
          },
        },
        { status: 201 },
      );
    },
  );

  const app = await buildApp({ logger: false });
  try {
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
        email: `${shopId}@example.test`,
        fullName: 'Portal fixture',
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
    await sql`insert into shops (country_code, id, name, slug) values
      ('ES', ${shopId}, 'First fixture', ${shopId}), ('ES', ${secondShop}, 'Second fixture', ${secondShop}),
      ('ES', ${unrelatedShop}, 'Unrelated fixture', ${unrelatedShop})`;
    await sql`insert into shop_members (shop_id, user_id, role) values
      (${shopId}, ${userId}, 'admin'), (${secondShop}, ${userId}, 'owner')`;
    await sql`insert into shop_billing
      (shop_id, plan, environment, customer_id, subscription_id, provider_status, access_until, cancellation_at)
      values (${shopId}, 'solo', 'sandbox', ${firstCustomer}, ${firstSubscription}, 'active', ${boundary}, ${boundary}),
        (${secondShop}, 'team', 'sandbox', ${secondCustomer}, ${secondSubscription}, 'past_due', ${boundary}, null)`;

    const portal = (target: string) =>
      api
        .post('/api/v1/billing/portal')
        .set({ ...headers, 'x-shop-id': target });
    const usage = () =>
      api.get('/api/v1/billing/usage').set({ ...headers, 'x-shop-id': shopId });
    assert.equal(
      readTestResponseField((await usage().expect(200)).body, 'portal'),
      undefined,
    );
    await portal(shopId).send({}).expect(403);
    await portal(unrelatedShop).send({}).expect(403);
    await api
      .post('/api/v1/billing/portal')
      .set({ Origin: origin, Cookie: cookie, 'x-shop-id': secondShop })
      .send({})
      .expect(403);
    await portal(secondShop).send({ customerId: firstCustomer }).expect(400);
    assert.equal(calls.length, 0);

    await sql`update shop_members set role = 'owner' where shop_id = ${shopId} and user_id = ${userId}`;
    const current = await usage().expect(200);
    assert.equal(readTestResponseField(current.body, 'plan'), 'solo');
    assert.deepEqual(readTestResponseField(current.body, 'portal'), {
      cancellationAt: boundary,
      paymentReviewAt: null,
    });
    const first = await portal(shopId)
      .send({})
      .expect(200)
      .expect('Cache-Control', 'no-store');
    const renewed = await portal(shopId).send({}).expect(200);
    assert.notEqual(
      readTestResponseField(first.body, 'url'),
      readTestResponseField(renewed.body, 'url'),
    );
    const second = await portal(secondShop)
      .send({ destination: 'payment' })
      .expect(200);
    assert.match(billingResponseString(second.body, 'url'), /action=update$/);
    assert.deepEqual(calls, [firstCustomer, firstCustomer, secondCustomer]);

    mismatch = true;
    await portal(shopId).send({}).expect(503);
    mismatch = false;
    portalHost = 'sandbox-customer-portal.paddle.com.example.test';
    await portal(shopId).send({}).expect(503);
    portalHost = 'sandbox-customer-portal.paddle.com';
    duringProviderCall = async () => {
      await sql`update shop_members set role = 'admin' where shop_id = ${shopId} and user_id = ${userId}`;
    };
    await portal(shopId).send({}).expect(403);
  } finally {
    await app.close();
    await sql.end();
  }
});
