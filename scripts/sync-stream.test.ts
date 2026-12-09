import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { Module } from '@nestjs/common';
import { IdentityService } from '../src/modules/identity/identity.service.js';
import { DrizzleIdentityRepository } from '../src/modules/identity/identity.repository.js';
import { ShopGuard } from '../src/modules/identity/shop.guard.js';
import {
  SyncEvents,
  SyncEventSource,
  membershipEventScope,
} from '../src/modules/sync/sync-events.js';
import { SyncEventsController } from '../src/modules/sync/sync-events.controller.js';
import { PostgresSyncEvents } from '../src/modules/sync/postgres-sync-events.js';
import { testApplication } from './support/httpClient.js';
import { forbidden } from '../src/lib/errors.js';

@Module({
  controllers: [SyncEventsController],
  providers: [
    SyncEvents,
    ShopGuard,
    {
      provide: SyncEventSource,
      useValue: { ready: async () => {}, close: async () => {} },
    },
    { provide: IdentityService, useValue: {} },
  ],
})
class StreamFixture {}

test(
  'SSE authorizes the shop, delivers hints, and stops on membership revocation or source loss',
  { timeout: 10000 },
  async (t) => {
    t.mock.method(Math, 'random', () => 0);
    let allowed = true;
    const app = await testApplication(StreamFixture, [
      [
        IdentityService,
        {
          resolve: async ({
            request,
            shopId,
          }: {
            request: Request;
            shopId?: string;
          }) => {
            if (
              !allowed ||
              request.headers.cookie !== '__Host-neuton-session=fixture' ||
              shopId !== 'shop-a'
            )
              throw forbidden('Access denied');
            return {
              user: { id: 'user-a' },
              shop: { id: 'shop-a' },
              role: 'owner',
            };
          },
        },
      ],
    ]);
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    const url = `http://127.0.0.1:${address.port}/api/v1/sync/events`;
    const headers = { cookie: '__Host-neuton-session=fixture', 'x-shop-id': 'shop-a' };
    const abort = new AbortController();
    try {
      const denied = await fetch(url, {
        headers: { ...headers, 'x-shop-id': 'shop-b' },
      });
      assert.equal(denied.status, 403);
      const response = await fetch(url, { headers, signal: abort.signal });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type')!, /text\/event-stream/);
      const reader = response.body!.getReader();
      assert.match(
        new TextDecoder().decode((await reader.read()).value),
        /event: reconcile/,
      );
      const events = app.get(SyncEvents);
      events.changed('shop-a');
      assert.match(
        new TextDecoder().decode((await reader.read()).value),
        /event: reconcile/,
      );
      allowed = false;
      events.changed('shop-a');
      assert.equal((await reader.read()).done, true);
      assert.equal((await fetch(url, { headers })).status, 403, 'revoked membership cannot reconnect');
      allowed = true;
      const second = await fetch(url, { headers, signal: abort.signal });
      const other = second.body!.getReader();
      await other.read();
      events.unavailable();
      assert.equal((await other.read()).done, true);
    } finally {
      abort.abort();
      await app.close();
    }
  },
);

test('the PostgreSQL stream stops after a shop membership is removed', {
  skip: skipWithoutDisposableDatabase,
  timeout: 15000,
}, async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const { db, sql: connection } = await import('../src/db/client.js');
  const shopId = randomUUID();
  const userId = randomUUID();
  const email = `${userId}@example.com`;
  const events = new SyncEvents();
  const source = new PostgresSyncEvents(testDatabaseUrl!, events);
  const identity = new IdentityService(
    { verify: async (secret) => secret === 'fixture' ? { id: userId, email } : null },
    new DrizzleIdentityRepository(db),
  );
  const app = await testApplication(StreamFixture, [
    [IdentityService, identity], [SyncEvents, events], [SyncEventSource, source],
  ]);
  const abort = new AbortController();
  try {
    await db.execute(sql`insert into users(id,email,password_hash) values (${userId}::uuid,${email},'unused-fixture-hash')`);
    await db.execute(sql`insert into shops(country_code, id,name,slug) values ('ES', ${shopId}::uuid,'Stream fixture',${shopId})`);
    await db.execute(sql`insert into shop_members(shop_id,user_id,role) values (${shopId}::uuid,${userId}::uuid,'member')`);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };
    const url = `http://127.0.0.1:${port}/api/v1/sync/events`;
    const headers = { cookie: '__Host-neuton-session=fixture', 'x-shop-id': shopId };
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
    const stream = await fetch(url, { headers, signal });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    const hint = 'event: reconcile\ndata: {}\n\n';
    assert.equal(new TextDecoder().decode((await reader.read()).value), hint);
    const recipeId = randomUUID();
    await db.execute(sql`insert into recipes(id,shop_id,name) values (${recipeId}::uuid,${shopId}::uuid,'First stream change')`);
    assert.equal(new TextDecoder().decode((await reader.read()).value), hint);
    await db.execute(sql`delete from shop_members where shop_id=${shopId}::uuid and user_id=${userId}::uuid`);
    await db.execute(sql`update recipes set name='Second stream change' where id=${recipeId}::uuid`);
    assert.equal((await reader.read()).done, true);
    assert.equal((await fetch(url, { headers, signal })).status, 403);
  } finally {
    abort.abort();
    await app.close();
    await db.execute(sql`delete from shops where id=${shopId}::uuid`);
    await db.execute(sql`delete from users where id=${userId}::uuid`);
    await connection.end({ timeout: 5 });
  }
});

// Exercise connection timing without waiting for real heartbeats or using a database.
async function streamHarness(t: TestContext, enableTimers = true) {
  if (enableTimers) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const frames: string[] = [];
  const response = Object.assign(new EventEmitter(), {
    set() {},
    flushHeaders() {},
    write(frame: string): boolean {
      frames.push(frame);
      return true;
    },
    end: t.mock.fn(),
  });
  const actor = { shop: { id: 'shop-a' }, user: { id: 'user-a' }, role: 'owner' } as ActorContext;
  const resolve = t.mock.fn(async () => actor);
  const events = new SyncEvents();
  const controller = new SyncEventsController(
    events,
    { ready: async () => {}, close: async () => {} },
    { resolve } as unknown as IdentityService,
  );
  await controller.stream(
    actor,
    { headers: { cookie: '__Host-neuton-session=fixture' } } as Request,
    response as unknown as Response,
  );
  t.after(() => response.emit('close'));
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { actor, frames, response, resolve, events, tick };
}

test('an access hint wakes only the affected member and bypasses document batching', async (t) => {
  const h = await streamHarness(t);
  h.events.changed(membershipEventScope('shop-a', 'user-b'), 'access-change');
  assert.equal(h.frames.length, 1);
  h.events.changed(membershipEventScope('shop-a', 'user-a'), 'access-change');
  await h.tick(0);
  assert.deepEqual(h.frames, ['event: reconcile\ndata: {}\n\n', 'event: reconcile\ndata: {}\n\n']);
});

test('idle heartbeats reauthorize and cannot flush a jittered hint early', async (t) => {
  t.mock.method(Math, 'random', () => 0.999999);
  const h = await streamHarness(t);
  assert.equal(h.resolve.mock.callCount(), 1);
  h.events.changed('shop-b');
  await h.tick(5000);
  assert.equal(h.frames.length, 1);
  await h.tick(9000);
  h.events.changed('shop-a');
  await h.tick(1000); // Heartbeat during the 4.249 second change window.
  assert.deepEqual(h.frames, ['event: reconcile\ndata: {}\n\n', ': heartbeat\n\n']);
  assert.equal(h.resolve.mock.callCount(), 2);
  h.events.changed('shop-a'); // Does not restart the existing timer.
  await h.tick(3248);
  assert.equal(h.frames.length, 2);
  await h.tick(2);
  assert.equal(h.frames.length, 3);
  assert.equal(h.resolve.mock.callCount(), 3);
  await h.tick(11750);
  assert.equal(h.frames.at(-1), ': heartbeat\n\n');
  assert.equal(h.resolve.mock.callCount(), 4);
});

test('minimum batching is 250 ms and a hint during authorization gets a trailing send', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const h = await streamHarness(t);
  let release!: () => void;
  h.resolve.mock.mockImplementationOnce(() => new Promise((resolve) => {
    release = () => resolve(h.actor);
  }));
  h.events.changed('shop-a');
  await h.tick(249);
  assert.equal(h.resolve.mock.callCount(), 1);
  await h.tick(1);
  assert.equal(h.resolve.mock.callCount(), 2);
  h.events.changed('shop-a');
  release();
  await h.tick(0);
  assert.equal(h.frames.length, 2);
  await h.tick(250);
  assert.equal(h.frames.length, 3);
});

test('revocation blocks recovery hints, and disconnect cancels all pending work', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const h = await streamHarness(t);
  h.resolve.mock.mockImplementation(async () => {
    throw forbidden('Revoked');
  });
  h.events.recovered();
  await h.tick(250);
  assert.equal(h.frames.length, 1);
  assert.equal(h.response.end.mock.callCount(), 1);
  await h.tick(60000);
  assert.equal(h.frames.length, 1);
});

test('disconnect detaches listeners and cancels delayed hints', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const h = await streamHarness(t);
  h.events.changed('shop-a');
  h.response.emit('close');
  await h.tick(60000);
  assert.equal(h.frames.length, 1);
  assert.equal(h.resolve.mock.callCount(), 1);
  assert.equal(h.response.end.mock.callCount(), 1);
});

test('slow heartbeat clients are closed after the heartbeat identity check', async (t) => {
  const h = await streamHarness(t);
  h.response.write = () => false;
  await h.tick(15000);
  assert.equal(h.response.end.mock.callCount(), 1);
  assert.equal(h.resolve.mock.callCount(), 2);
  h.events.changed('shop-a');
  await h.tick(60000);
  assert.equal(h.resolve.mock.callCount(), 2);
});

test('an idle stream closes at its next authorization check after revocation', async (t) => {
  const h = await streamHarness(t);
  h.resolve.mock.mockImplementation(async () => { throw forbidden('Revoked'); });
  await h.tick(15000);
  assert.equal(h.resolve.mock.callCount(), 2);
  assert.equal(h.response.end.mock.callCount(), 1);
  assert.equal(h.frames.length, 1);
});

test('separate connections independently sample jitter for each new batch', async (t) => {
  const a = await streamHarness(t);
  const b = await streamHarness(t, false);
  const samples = [0, 0.999999, 0.5];
  t.mock.method(Math, 'random', () => samples.shift() ?? 0.5);
  a.events.changed('shop-a');
  b.events.changed('shop-a');
  await a.tick(250);
  assert.equal(a.frames.length, 2);
  assert.equal(b.frames.length, 1);
  await a.tick(4000);
  assert.equal(b.frames.length, 2);
  a.events.changed('shop-a');
  await a.tick(2249);
  assert.equal(a.frames.length, 2);
  await a.tick(1);
  assert.equal(a.frames.length, 3);
});
