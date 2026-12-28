import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { z } from 'zod';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';

const origin = 'https://app.example.test';
const solo = 'pri_00000000000000000000000001';
const team = 'pri_00000000000000000000000002';
const id = 'txn_00000000000000000000000001';
const ctm = 'ctm_00000000000000000000000001';
const cookieHeader = z.array(z.string());
const csrfBody = z.object({ token: z.string() });
const signupBody = z.object({ user: z.object({ id: z.string() }) });
const checkoutBody = z.object({ status: z.string() });
const usageBody = z.object({
  plan: z.string(),
  checkout: z
    .object({
      open: z
        .object({ id: z.string(), confirmationPending: z.boolean() })
        .nullable(),
    })
    .optional(),
});
const providerCheckoutBody = z.object({
  customer_id: z.string(),
  currency_code: z.string(),
  items: z.unknown(),
  custom_data: z.record(z.string(), z.string()),
});
process.env.APP_ORIGIN = origin;
process.env.PADDLE_CHECKOUT_ENVIRONMENT = 'sandbox';
process.env.PADDLE_SANDBOX_CLIENT_TOKEN = 'test_fixture';
process.env.PADDLE_SANDBOX_API_KEY = 'pdl_sdbx_apikey_fixture';
process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = solo;
process.env.PADDLE_SANDBOX_TEAM_PRICE_ID = team;

test('checkout is owner-scoped, preserves one provider draft on a lost response, and stays unconfirmed until payment', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { sql } = await import('../src/db/client.js');
  const { buildApp } = await import('../src/app.js');
  const shopId = randomUUID();
  const otherShop = randomUUID();
  const email = `${randomUUID()}@example.test`;
  let writes = 0;
  let row: Record<string, unknown> | undefined;
  const fetchReal = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (url: URL, options?: RequestInit) => {
      if (!(url instanceof URL) || url.hostname !== 'sandbox-api.paddle.com')
        return fetchReal(url, options);
      if (url.pathname === '/customers') {
        return Response.json({
          data: [
            {
              id: ctm,
              email,
              status: 'active',
              custom_data: { neuton_shop: shopId },
            },
          ],
        });
      }
      if (url.pathname === '/transactions' && options?.method === 'POST') {
        writes++;
        if (typeof options.body !== 'string') {
          throw new Error('Expected a serialized Paddle checkout request');
        }
        const body = providerCheckoutBody.parse(JSON.parse(options.body));
        assert.equal(body.customer_id, ctm);
        assert.equal(body.currency_code, 'USD');
        assert.deepEqual(body.items, [{ price_id: solo, quantity: 1 }]);
        row = {
          id,
          customer_id: ctm,
          origin: 'api',
          status: 'draft',
          custom_data: body.custom_data,
          items: [{ price: { id: solo }, quantity: 1 }],
        };
        throw new TypeError('Response was lost after Paddle created the draft');
      }
      if (url.pathname === '/transactions') {
        return Response.json({
          data: row ? [row] : [],
          meta: { pagination: { has_more: false } },
        });
      }
      assert.equal(url.pathname, `/transactions/${id}`);
      if (options?.method === 'PATCH' && row) row.status = 'canceled';
      return Response.json({ data: row });
    },
  );
  const app = await buildApp({ logger: false });
  try {
    const api = request(app.getHttpServer());
    const proof = await api
      .post('/api/v1/auth/csrf')
      .set('Origin', origin)
      .expect(200);
    const contextCookie = requireTestValue(
      requireTestValue(
        cookieHeader.parse(proof.headers['set-cookie'])[0],
      ).split(';')[0],
    );
    const signup = await api
      .post('/api/v1/auth/signup')
      .set({
        Origin: origin,
        Cookie: contextCookie,
        'X-CSRF-Token': csrfBody.parse(proof.body).token,
      })
      .send({ email, fullName: 'Checkout fixture', password: 'testpass10' })
      .expect(201);
    const cookie = cookieHeader
      .parse(signup.headers['set-cookie'])
      .map((value) => value.split(';')[0])
      .join('; ');
    const userId = signupBody.parse(signup.body).user.id;
    const csrf = await api
      .post('/api/v1/auth/csrf')
      .set({ Origin: origin, Cookie: cookie })
      .expect(200);
    const auth = {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrfBody.parse(csrf.body).token,
    };
    await sql`insert into shops (country_code, id, name, slug) values ('ES', ${shopId}, 'Checkout fixture', ${shopId}), ('ES', ${otherShop}, 'Other fixture', ${otherShop})`;
    await sql`insert into shop_members (shop_id, user_id, role) values (${shopId}, ${userId}, 'admin'), (${otherShop}, ${userId}, 'owner')`;
    const begin = (target = shopId) =>
      api
        .post('/api/v1/billing/checkout')
        .set({ ...auth, 'x-shop-id': target });
    const usage = () =>
      api.get('/api/v1/billing/usage').set({ ...auth, 'x-shop-id': shopId });
    await begin().send({ plan: 'solo' }).expect(403);
    assert.equal(
      usageBody.parse((await usage().expect(200)).body).checkout,
      undefined,
    );
    await sql`update shop_members set role = 'owner' where shop_id = ${shopId} and user_id = ${userId}`;
    await begin(otherShop).send({ plan: 'solo' }).expect(409);
    await begin().send({ plan: 'free' }).expect(400);
    await begin().send({ plan: 'solo', customerId: ctm }).expect(400);
    const [first, second] = await Promise.all([
      begin().send({ plan: 'solo' }).expect(200),
      begin().send({ plan: 'solo' }).expect(200),
    ]);
    assert.ok(
      [first, second]
        .map(({ body }) => checkoutBody.parse(body).status)
        .includes('pending'),
    );
    const recovered = await begin().send({ plan: 'solo' }).expect(200);
    assert.deepEqual(recovered.body, {
      status: 'ready',
      transactionId: id,
      clientToken: 'test_fixture',
      environment: 'sandbox',
    });
    assert.equal(writes, 1);
    assert.equal(
      checkoutBody.parse(
        (await begin().send({ plan: 'team' }).expect(200)).body,
      ).status,
      'existing',
    );
    assert.equal(
      checkoutBody.parse(
        (await begin().send({ plan: 'solo', verifyOnly: true }).expect(200))
          .body,
      ).status,
      'pending',
    );
    const waiting = usageBody.parse((await usage().expect(200)).body);
    assert.equal(waiting.plan, 'free');
    const open = requireTestValue(waiting.checkout?.open);
    assert.equal(open.confirmationPending, true);
    const cancel = (target: string) =>
      api
        .delete('/api/v1/billing/checkout')
        .set({ ...auth, 'x-shop-id': target })
        .send({ checkoutId: open.id });
    await cancel(otherShop).expect(200);
    assert.equal(row?.status, 'draft');
    await cancel(shopId).expect(200);
    assert.equal(row.status, 'canceled');
    assert.equal(
      usageBody.parse((await usage().expect(200)).body).checkout?.open,
      null,
    );
  } finally {
    await app.close();
    await sql.end();
  }
});
