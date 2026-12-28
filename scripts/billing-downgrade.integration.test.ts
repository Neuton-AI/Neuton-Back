import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { z } from 'zod';
import {
  billingCookiePairs,
  billingResponseString,
  readBillingRequestJson,
} from './support/billingTestHttp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const origin = 'https://app.example.test';
const team = 'pri_00000000000000000000000051';
const solo = 'pri_00000000000000000000000052';
const customer = 'ctm_00000000000000000000000051';
const subscription = 'sub_00000000000000000000000051';
const purchase = 'txn_00000000000000000000000051';
const renewal = 'txn_00000000000000000000000052';
const apiKey = 'pdl_live_apikey_fixture';
Object.assign(process.env, {
  APP_ORIGIN: origin,
  PADDLE_LIVE_API_KEY: apiKey,
  PADDLE_LIVE_TEAM_PRICE_ID: team,
  PADDLE_LIVE_SOLO_PRICE_ID: solo,
});

test('schedules Solo once, retains paid Team and existing usage, and reconciles cancellation and the Solo renewal', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { buildApp } = await import('../src/app.js');
  const { db, sql } = await import('../src/db/client.js');
  const { shopBilling } = await import('../src/db/schema/billing.js');
  const { createPaddleReader } = await import(
    '../src/modules/billing/paddleReader.js'
  );
  const { prepareSubscription } = await import(
    '../src/modules/billing/paddleProjection.js'
  );
  const { readShopUsage } = await import(
    '../src/modules/billing/usage.persistence.js'
  );
  const now = new Date();
  const day = 86_400_000;
  const start = new Date(+now - day).toISOString();
  const end = new Date(+now + day).toISOString();
  const nextEnd = new Date(+now + 31 * day).toISOString();
  const shop = randomUUID();
  const otherShop = randomUUID();
  let price = team;
  let providerPeriod = { starts_at: start, ends_at: end };
  let change: { action: string; effective_at: string } | null = null;
  let metadata: Record<string, unknown> = { checkout: 'keep' };
  let transactions: unknown[] = [];
  let writes = 0;
  const original = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (url: URL, options?: RequestInit) => {
      if (!(url instanceof URL) || url.hostname !== 'api.paddle.com')
        return original(url, options);
      if (url.pathname === '/adjustments') return Response.json({ data: [] });
      if (url.pathname === '/transactions')
        return Response.json({ data: transactions });
      assert.equal(url.pathname, `/subscriptions/${subscription}`);
      if (options?.method === 'PATCH') {
        writes++;
        const value = readBillingRequestJson(options.body);
        assert.deepEqual(readTestResponseField(value, 'items'), [
          { price_id: solo, quantity: 1 },
        ]);
        assert.equal(
          readTestResponseField(value, 'proration_billing_mode'),
          'do_not_bill',
        );
        const customData = z
          .record(z.string(), z.unknown())
          .parse(readTestResponseField(value, 'custom_data'));
        assert.equal(customData.checkout, 'keep');
        if (writes === 1) {
          return Response.json(
            { error: { code: 'subscription_locked_pending_changes' } },
            { status: 400 },
          );
        }
        metadata = customData;
        price = solo;
        throw new TypeError(
          'response lost after saving the next renewal price',
        );
      }
      return Response.json({
        data: {
          id: subscription,
          customer_id: customer,
          status: 'active',
          collection_mode: 'automatic',
          currency_code: 'USD',
          items: [{ price: { id: price }, quantity: 1 }],
          current_billing_period: providerPeriod,
          next_billed_at: providerPeriod.ends_at,
          scheduled_change: change,
          custom_data: metadata,
        },
      });
    },
  );

  const app = await buildApp({ logger: false });
  const workerLock = await sql.reserve();
  try {
    await workerLock`select pg_advisory_lock(hashtext('test:paddle-live-reconciliation'))`;
    const api = request(app.getHttpServer());
    const token = await api
      .post('/api/v1/auth/csrf')
      .set('Origin', origin)
      .expect(200);
    const [context] = billingCookiePairs(token.headers['set-cookie']);
    const signup = await api
      .post('/api/v1/auth/signup')
      .set({
        Origin: origin,
        Cookie: requireTestValue(context),
        'X-CSRF-Token': billingResponseString(token.body, 'token'),
      })
      .send({
        email: `${shop}@example.test`,
        fullName: 'Downgrade fixture',
        password: 'testpass10',
      })
      .expect(201);
    const cookie = billingCookiePairs(signup.headers['set-cookie']).join('; ');
    const user = billingResponseString(signup.body, 'user', 'id');
    const csrf = await api
      .post('/api/v1/auth/csrf')
      .set({ Origin: origin, Cookie: cookie })
      .expect(200);
    const headers = {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': billingResponseString(csrf.body, 'token'),
    };
    await sql`insert into shops (country_code, id, name, slug) values ('ES', ${shop}, 'Team shop', ${shop}), ('ES', ${otherShop}, 'Other shop', ${otherShop})`;
    await sql`insert into shop_members (shop_id, user_id, role) values (${shop}, ${user}, 'admin'), (${otherShop}, ${user}, 'owner')`;
    await sql`insert into shop_billing
      (shop_id, plan, environment, customer_id, subscription_id, provider_status, payment_id, paid_plan, paid_from, paid_through, access_until)
      values (${shop}, 'team', 'live', ${customer}, ${subscription}, 'active', ${purchase}, 'team', ${start}, ${end}, ${end})`;
    const recipes = await sql<
      { id: string; name: string }[]
    >`insert into recipes (shop_id, name, status)
      select ${shop}, 'Recipe ' || number, 'verified' from generate_series(1, 35) number returning id, name`;
    const schedule = (effectiveAt = end, shopId = shop) =>
      api
        .post('/api/v1/billing/downgrade')
        .set({ ...headers, 'x-shop-id': shopId })
        .send({ effectiveAt });
    const read = () =>
      api
        .get('/api/v1/billing/usage')
        .set({ Cookie: cookie, 'x-shop-id': shop })
        .expect(200);
    const project = async (at: Date) => {
      const [billing] = await db
        .select()
        .from(shopBilling)
        .where(eq(shopBilling.shopId, shop));
      const result = await prepareSubscription(
        db,
        createPaddleReader('live', apiKey),
        requireTestValue(billing),
      );
      await db.transaction((transaction) =>
        requireTestValue(result)(transaction, at),
      );
    };

    await schedule().expect(403);
    await sql`update shop_members set role = 'owner' where shop_id = ${shop} and user_id = ${user}`;
    assert.deepEqual(readTestResponseField((await read()).body, 'downgrade'), {
      status: 'available',
      effectiveAt: end,
    });
    await schedule(start).expect(409);
    await schedule(end, otherShop).expect(409);
    assert.equal(
      readTestResponseField((await schedule().expect(200)).body, 'status'),
      'failed',
    );
    assert.equal(
      readTestResponseField((await read()).body, 'downgrade', 'status'),
      'failed',
    );
    const responses = await Promise.all([
      schedule().expect(200),
      schedule().expect(200),
    ]);
    assert.ok(
      responses.every(
        ({ body }) => readTestResponseField(body, 'status') === 'confirming',
      ),
    );
    assert.equal(writes, 2);
    await project(now);
    assert.equal(
      readTestResponseField((await read()).body, 'downgrade', 'status'),
      'scheduled',
    );
    assert.equal(
      readTestResponseField((await schedule().expect(200)).body, 'status'),
      'scheduled',
    );
    assert.equal(
      (await readShopUsage(db, shop, new Date(+new Date(end) - 1))).plan,
      'team',
    );

    change = { action: 'cancel', effective_at: end };
    await project(now);
    assert.equal(
      readTestResponseField((await read()).body, 'downgrade', 'status'),
      'conflict',
    );
    assert.equal(writes, 2);
    change = null;

    // Paddle already holds the Solo price. The app does no work at renewal until it comes back online.
    providerPeriod = { starts_at: end, ends_at: nextEnd };
    transactions = [
      {
        id: renewal,
        customer_id: customer,
        subscription_id: subscription,
        status: 'completed',
        origin: 'subscription_recurring',
        items: [{ price: { id: solo }, quantity: 1 }],
        billing_period: providerPeriod,
      },
    ];
    const after = new Date(+new Date(end) + 60_000);
    await project(after);
    const usage = await readShopUsage(db, shop, after);
    assert.equal(usage.plan, 'solo');
    assert.equal(usage.recipes.used, 35);
    assert.equal(usage.recipes.limit, 10);
    assert.equal(usage.receipts.limit, 25);
    assert.equal(
      readTestResponseField((await read()).body, 'downgrade'),
      undefined,
    );
    const saved = requireTestValue(recipes[34]);
    const detail = await api
      .get(`/api/v1/recipes/${saved.id}`)
      .set({ Cookie: cookie, 'x-shop-id': shop })
      .expect(200);
    assert.equal(
      readTestResponseField(detail.body, 'recipe', 'name'),
      saved.name,
    );
    const rejected = await api
      .post('/api/v1/recipes')
      .set({ ...headers, 'x-shop-id': shop })
      .send({
        name: 'Over quota',
        ingredients: [
          {
            extractedName: 'Flour',
            rawMaterialName: 'Flour',
            quantity: 10,
            rawSrcUnit: 'g',
          },
        ],
      })
      .expect(409);
    assert.equal(
      readTestResponseField(rejected.body, 'error', 'code'),
      'QUOTA_EXCEEDED',
    );
    assert.equal(writes, 2);
  } finally {
    await app.close();
    await sql`delete from shops where id in (${shop}, ${otherShop})`;
    await workerLock`select pg_advisory_unlock(hashtext('test:paddle-live-reconciliation'))`;
    workerLock.release();
    await sql.end();
  }
});
