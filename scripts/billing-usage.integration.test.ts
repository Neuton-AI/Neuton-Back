import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import {
  billingCookiePairs,
  billingResponseString,
} from './support/billingTestHttp.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const origin = 'https://app.example.test';
process.env.APP_ORIGIN = origin;

test('billing usage stays shop-scoped across a timezone change and month rollover', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const { db, sql: appSql } = await import('../src/db/client.js');
  try {
    const { readShopUsage } = await import(
      '../src/modules/billing/usage.persistence.js'
    );
    const shopId = randomUUID();
    const otherId = randomUUID();
    await sql`insert into shops (country_code, id, name, slug, timezone) values
      ('ES', ${shopId}, 'Usage fixture', ${shopId}, 'America/New_York'), ('ES', ${otherId}, 'Other', ${otherId}, 'UTC')`;
    await sql`insert into shop_billing (shop_id, plan) values (${shopId}, 'solo')`;
    await sql`insert into recipes (shop_id, name, status, is_active) values
      (${shopId}, 'Saved', 'verified', true), (${shopId}, 'Archived', 'verified', false),
      (${shopId}, 'Manual draft', 'pending', true),
      (${otherId}, 'Other recipe', 'verified', true)`;
    await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
      values (${shopId}, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'UTC')`;
    await sql`insert into document_usage (shop_id, kind, document_id, period_start, committed_at)
      values (${shopId}, 'receipt', ${randomUUID()}, '2026-11-01T00:00:00Z', '2026-11-20T00:00:00Z')`;

    const current = await readShopUsage(
      db,
      shopId,
      new Date('2026-11-29T10:00:00Z'),
    );
    assert.deepEqual(current, {
      plan: 'solo',
      recipes: { used: 2, reserved: 0, limit: 10 },
      receipts: {
        used: 1,
        reserved: 0,
        limit: 25,
        resetsAt: '2026-12-01T00:00:00.000Z',
      },
    });
    const next = await readShopUsage(
      db,
      shopId,
      new Date('2026-12-01T01:00:00Z'),
    );
    assert.deepEqual(next.receipts, {
      used: 0,
      reserved: 0,
      limit: 25,
      resetsAt: '2027-01-01T05:00:00.000Z',
    });
    const other = await readShopUsage(
      db,
      otherId,
      new Date('2026-11-29T10:00:00Z'),
    );
    assert.equal(other.plan, 'free');
    assert.equal(other.receipts.used, 0);
    const { AppModule } = await import('../src/app.js');
    const { testApplication } = await import('./support/httpClient.js');
    const { default: request } = await import('supertest');
    const app = await testApplication(AppModule, [], { origins: [origin] });
    try {
      const api = request(app.getHttpServer());
      const proof = await api
        .post('/api/v1/auth/csrf')
        .set('origin', origin)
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
          email: `${randomUUID()}@example.test`,
          password: 'testpass10',
          fullName: 'Billing user',
        })
        .expect(201);
      const cookie = billingCookiePairs(signup.headers['set-cookie']).join(
        '; ',
      );
      const userId = billingResponseString(signup.body, 'user', 'id');
      const route = () =>
        api
          .get('/api/v1/billing/usage')
          .set({ Origin: origin, Cookie: cookie, 'x-shop-id': shopId });
      await route().expect(403);
      await sql`insert into shop_members (shop_id, user_id, role) values (${shopId}, ${userId}, 'member')`;
      for (const role of ['member', 'admin', 'owner']) {
        await sql`update shop_members set role = ${role} where shop_id = ${shopId} and user_id = ${userId}`;
        const response = await route().expect(200);
        const body: unknown = response.body;
        assert.equal(readTestResponseField(body, 'plan'), 'solo');
        assert.equal(
          readTestResponseField(body, 'canManageBilling'),
          role === 'owner',
        );
      }
    } finally {
      await app.close();
    }
  } finally {
    await Promise.all([sql.end(), appSql.end()]);
  }
});
