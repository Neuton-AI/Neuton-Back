import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import request from 'supertest';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const sandboxSecret = randomBytes(32).toString('hex');
const liveSecret = randomBytes(32).toString('hex');
process.env.PADDLE_SANDBOX_WEBHOOK_SECRET = sandboxSecret;
process.env.PADDLE_LIVE_WEBHOOK_SECRET = liveSecret;

function signed(
  body: string,
  secret = sandboxSecret,
  timestamp = Math.floor(Date.now() / 1000),
) {
  return `ts=${timestamp};h1=${createHmac('sha256', secret).update(`${timestamp}:${body}`).digest('hex')}`;
}

test('Paddle intake authenticates exact bytes, persists once per environment, and leaves shop state alone', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { buildApp } = await import('../src/app.js');
  const { db, sql: appSql } = await import('../src/db/client.js');
  const { claimPaddleEvent, settlePaddleEvent } = await import(
    '../src/modules/billing/paddleInbox.js'
  );
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const app = await buildApp({ logger: false });
  const eventId = `evt_${randomBytes(13).toString('hex')}`;
  const shopId = randomUUID();
  const data = { id: 'txn_fixture', custom_data: { shopId } };
  const body = JSON.stringify(
    {
      event_id: eventId,
      event_type: 'transaction.completed',
      occurred_at: '2026-11-29T21:00:00.123456Z',
      data,
    },
    null,
    2,
  );
  const post = (payload: string, signature: string, environment = 'sandbox') =>
    request(app.getHttpServer())
      .post(`/api/v1/billing/webhooks/paddle/${environment}`)
      .set('Content-Type', 'application/json')
      .set('Paddle-Signature', signature)
      .send(payload);
  try {
    await sql`select pg_advisory_lock(hashtext('test:paddle-event-inbox'))`;
    assert.equal(
      (
        await sql`select relrowsecurity from pg_class where oid = 'paddle_event_inbox'::regclass`
      )[0]?.relrowsecurity,
      true,
    );
    await sql`insert into shops (country_code, id, name, slug) values ('ES', ${shopId}, 'Webhook fixture', ${shopId})`;
    await sql`insert into shop_billing (shop_id, plan) values (${shopId}, 'free')`;

    await post(body, signed(body, liveSecret)).expect(401);
    await post(body, signed(body), 'live').expect(401);
    await post(`${body.trim()}\n`, signed(body)).expect(401);
    await post(
      body,
      signed(body, sandboxSecret, Math.floor(Date.now() / 1000) - 30),
    ).expect(401);
    await post(body, signed(body), 'other').expect(404);
    await post('{}', signed('{}')).expect(400);
    assert.equal(
      (
        await sql`select event_id from paddle_event_inbox where event_id = ${eventId}`
      ).length,
      0,
    );

    await Promise.all([
      post(body, signed(body)).expect(200),
      post(body, signed(body)).expect(200),
    ]);
    await post(body, signed(body, liveSecret), 'live').expect(200);
    const stored = await sql<
      { environment: string; event_type: string; payload: unknown }[]
    >`select environment, event_type, payload from paddle_event_inbox
      where event_id = ${eventId} order by environment`;
    assert.deepEqual(
      stored.map((row) => row.environment),
      ['live', 'sandbox'],
    );
    assert.equal(stored[1]?.event_type, 'transaction.completed');
    assert.deepEqual(stored[1].payload, data);
    assert.equal(
      (await sql`select plan from shop_billing where shop_id = ${shopId}`)[0]
        ?.plan,
      'free',
    );

    const now = new Date(Date.now() + 1000);
    const [claim, contender] = await Promise.all([
      claimPaddleEvent(db, 'sandbox', now),
      claimPaddleEvent(db, 'sandbox', now),
    ]);
    const first = claim ?? contender;
    assert.equal(claim && contender, undefined);
    assert.equal(first?.eventId, eventId);
    assert.equal(first.attempts, 1);
    assert.equal(first.occurredAt, '2026-11-29T21:00:00.123456Z');
    assert.equal(
      await settlePaddleEvent(db, requireTestValue(first), now, 'retry'),
      true,
    );
    assert.equal(await claimPaddleEvent(db, 'sandbox', now), undefined);

    const later = new Date(now.getTime() + 10_000);
    const second = await claimPaddleEvent(db, 'sandbox', later);
    assert.equal(second?.attempts, 2);
    const afterExpiry = new Date(later.getTime() + 61_000);
    const reclaimed = await claimPaddleEvent(db, 'sandbox', afterExpiry);
    assert.equal(reclaimed?.attempts, 3);
    assert.equal(
      await settlePaddleEvent(
        db,
        requireTestValue(second),
        afterExpiry,
        'processed',
      ),
      false,
    );
    assert.equal(
      await settlePaddleEvent(
        db,
        requireTestValue(reclaimed),
        afterExpiry,
        'processed',
      ),
      true,
    );
    await post(body, signed(body)).expect(200);
    assert.equal(await claimPaddleEvent(db, 'sandbox', afterExpiry), undefined);
  } finally {
    await sql`delete from paddle_event_inbox where event_id = ${eventId}`;
    await sql`select pg_advisory_unlock(hashtext('test:paddle-event-inbox'))`;
    await app.close();
    await appSql.end();
    await sql.end();
  }
});
