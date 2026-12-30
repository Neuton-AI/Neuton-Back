import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import express, { type Request } from 'express';
import { forbidden } from '../src/lib/errors.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { DrizzleIdentityRepository } from '../src/modules/identity/identity.repository.js';
import { IdentityService } from '../src/modules/identity/identity.service.js';
import { SessionGuard } from '../src/modules/identity/session.guard.js';
import { ShopGuard } from '../src/modules/identity/shop.guard.js';
import { PostgresSyncEvents } from '../src/modules/sync/postgres-sync-events.js';
import { SyncEventsController } from '../src/modules/sync/sync-events.controller.js';
import {
  invitationEventScope,
  membershipEventScope,
  SyncEventSource,
  SyncEvents,
} from '../src/modules/sync/sync-events.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { testApplication } from './support/httpClient.js';
import { actorFor } from './support/nestOrdersApp.js';
import { requireTestValue } from './support/requireTestValue.js';
import { testDatabase } from './support/testDatabase.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

@Module({
  controllers: [SyncEventsController],
  providers: [
    SyncEvents,
    SessionGuard,
    ShopGuard,
    {
      provide: SyncEventSource,
      useValue: {
        ready: () => Promise.resolve(undefined),
        close: () => Promise.resolve(undefined),
      },
    },
    { provide: IdentityService, useValue: {} },
  ],
})
class StreamFixture {
  readonly path = '/api/v1/sync/events';
}

async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const frame = await reader.read();
  assert.ok(!frame.done, 'Expected the stream to send a frame');
  return new TextDecoder().decode(frame.value);
}

test('invitation streams distinguish listener loss and revoked access', {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const userId = randomUUID();
  const changedUserId = randomUUID();
  const requestedShopId = randomUUID();
  const contact = 'stream-user@example.test';
  const records: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, record) => records.push(record) },
    {},
    'debug',
  );
  let verifiedUserId = userId;
  const identity = new IdentityService(
    {
      verify: (token) =>
        Promise.resolve(
          token === 'stream-fixture'
            ? { id: verifiedUserId, email: contact }
            : null,
        ),
    },
    {
      findMembership: () => Promise.resolve(null),
      findShop: () => Promise.resolve(null),
      findProfile: () => Promise.resolve(null),
    },
  );
  const app = await testApplication(
    StreamFixture,
    [[IdentityService, identity]],
    { logger },
  );
  await app.listen(0, '127.0.0.1');
  const path = '/api/v1/shop-invitations/events';
  const url = new URL(path, await app.getUrl());
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await app.close();
  });
  const events = app.get(SyncEvents);
  for (const reason of ['listener_lost', 'access_revoked'] as const) {
    const before = records.length;
    const response = await fetch(url, {
      signal: abort.signal,
      headers: {
        cookie: '__Host-neuton-session=stream-fixture',
        'x-shop-id': requestedShopId,
      },
    });
    assert.equal(response.status, 200);
    const reader = requireTestValue(response.body).getReader();
    assert.match(await readFrame(reader), /event: invitations-changed/);
    if (reason === 'listener_lost') {
      events.unavailable();
    } else {
      verifiedUserId = changedUserId;
      events.changed(invitationEventScope(userId));
    }
    assert.equal((await reader.read()).done, true);

    const streamRecords = records.slice(before);
    assert.deepEqual(
      streamRecords.map(({ event, outcome }) => [event, outcome]),
      [
        ['sync_stream_event', 'opened'],
        [
          'http_request_completed',
          reason === 'listener_lost' ? 'degraded' : 'rejected',
        ],
        ['sync_stream_event', reason],
      ],
    );
    const [opened, completion, closed] = streamRecords;
    assert.ok(opened && closed && completion);
    assert.equal(opened.operation, 'sync.stream');
    assert.equal(opened.stage, 'sync.stream.setup');
    assert.equal(closed.stage, 'sync.stream.lifetime');
    assert.equal(closed.reason, reason);
    assert.equal(completion.reason, reason);
    assert.equal(completion.route, path);
    for (const record of streamRecords) {
      assert.equal(record.requestId, completion.diagnosticId);
      assert.equal(record.userId, userId);
      assert.equal(record.shopId, undefined);
    }
  }
  const captured = JSON.stringify(records);
  for (const privateValue of [
    contact,
    changedUserId,
    requestedShopId,
    'stream-fixture',
  ]) {
    assert.equal(captured.includes(privateValue), false);
  }
});

test('SSE authorizes the shop, delivers hints, and stops on membership revocation or source loss', {
  timeout: 10000,
}, async (t) => {
  t.mock.method(Math, 'random', () => 0);
  let allowed = true;
  const logs: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    { write: (_level, _message, record) => logs.push(record) },
    {},
    'info',
  );
  const app = await testApplication(
    StreamFixture,
    [
      [
        IdentityService,
        {
          resolve: ({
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
            return Promise.resolve({
              user: { id: 'user-a' },
              shop: { id: 'shop-a' },
              role: 'owner',
            });
          },
        },
      ],
    ],
    { logger },
  );
  await app.listen(0, '127.0.0.1');
  const url = new URL(
    `${app.get(StreamFixture).path}?cursor=synthetic-stream-cursor`,
    await app.getUrl(),
  );
  const syncRunId = randomUUID();
  const headers = {
    cookie: '__Host-neuton-session=fixture',
    'x-shop-id': 'shop-a',
    'x-sync-run-id': syncRunId,
  };
  const abort = new AbortController();
  try {
    const denied = await fetch(url, {
      headers: { ...headers, 'x-shop-id': 'shop-b' },
    });
    assert.equal(denied.status, 403);
    const response = await fetch(url, { headers, signal: abort.signal });
    assert.equal(response.status, 200);
    assert.match(
      requireTestValue(response.headers.get('content-type')),
      /text\/event-stream/,
    );
    const reader = requireTestValue(response.body).getReader();
    assert.match(await readFrame(reader), /event: reconcile/);
    const events = app.get(SyncEvents);
    events.changed('shop-a');
    assert.match(await readFrame(reader), /event: reconcile/);
    allowed = false;
    events.changed('shop-a');
    assert.equal((await reader.read()).done, true);
    assert.equal(
      (await fetch(url, { headers })).status,
      403,
      'revoked membership cannot reconnect',
    );
    allowed = true;
    const second = await fetch(url, { headers, signal: abort.signal });
    const other = requireTestValue(second.body).getReader();
    await other.read();
    events.unavailable();
    assert.equal((await other.read()).done, true);
    const lifecycle = logs.filter(({ event }) => event === 'sync_stream_event');
    assert.deepEqual(
      lifecycle.map(({ outcome, stage, reason }) => [outcome, stage, reason]),
      [
        ['open_failed', 'sync.stream.setup', 'permission_denied'],
        ['opened', 'sync.stream.setup', 'none'],
        ['access_revoked', 'sync.stream.lifetime', 'access_revoked'],
        ['open_failed', 'sync.stream.setup', 'permission_denied'],
        ['opened', 'sync.stream.setup', 'none'],
        ['listener_lost', 'sync.stream.lifetime', 'listener_lost'],
      ],
    );
    assert.ok(
      lifecycle.every(
        ({ route, syncRunId: runId }) =>
          route === '/api/v1/sync/events' && runId === syncRunId,
      ),
    );
    assert.equal(lifecycle[1]?.requestId, lifecycle[2]?.requestId);
    assert.equal(lifecycle[4]?.requestId, lifecycle[5]?.requestId);
    assert.notEqual(lifecycle[1]?.requestId, lifecycle[4]?.requestId);
    assert.doesNotMatch(
      JSON.stringify(logs),
      /synthetic-stream-cursor|__Host-neuton-session/,
    );
  } finally {
    abort.abort();
    await app.close();
  }
});

test('invitation telemetry distinguishes listener setup failure from an opened client disconnect', {
  timeout: 10_000,
}, async () => {
  const user = actorFor().user;
  let ready = false;
  const logs: Record<string, unknown>[] = [];
  const disconnect = new AbortController();
  const lifecycleEvents = new EventEmitter();
  const logger = new LoggerImpl(
    {
      write: (_level, _message, record) => {
        logs.push(record);
        if (record.outcome === 'client_disconnected')
          lifecycleEvents.emit('disconnect');
      },
    },
    {},
    'info',
  );
  const app = await testApplication(
    StreamFixture,
    [
      [IdentityService, { authenticate: () => Promise.resolve({ user }) }],
      [
        SyncEventSource,
        {
          ready: () =>
            ready
              ? Promise.resolve()
              : Promise.reject(new Error('private-listener-error')),
          close: () => Promise.resolve(),
        },
      ],
    ],
    { logger },
  );
  try {
    await app.listen(0, '127.0.0.1');
    const url = new URL('/api/v1/shop-invitations/events', await app.getUrl());
    const headers = { 'x-sync-run-id': randomUUID() };
    const failed = await fetch(url, { headers });
    assert.equal(failed.status, 503);
    assert.equal(await failed.text(), '');
    ready = true;
    const opened = await fetch(url, { headers, signal: disconnect.signal });
    assert.equal(opened.status, 200);
    const reader = requireTestValue(opened.body).getReader();
    assert.equal(
      await readFrame(reader),
      'event: invitations-changed\ndata: {}\n\n',
    );
    const disconnected = once(lifecycleEvents, 'disconnect');
    disconnect.abort();
    await disconnected;
    const lifecycle = logs.filter(({ event }) => event === 'sync_stream_event');
    assert.deepEqual(
      lifecycle.map(({ outcome, stage, reason }) => [outcome, stage, reason]),
      [
        ['open_failed', 'sync.stream.setup', 'dependency_unavailable'],
        ['opened', 'sync.stream.setup', 'none'],
        ['client_disconnected', 'sync.stream.lifetime', 'client_disconnected'],
      ],
    );
    assert.ok(
      lifecycle.every(
        ({ route, syncRunId }) =>
          route === '/api/v1/shop-invitations/events' &&
          syncRunId === undefined,
      ),
    );
    assert.doesNotMatch(JSON.stringify(logs), /private-listener-error/);
  } finally {
    disconnect.abort();
    await app.close();
  }
});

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
  const source = new PostgresSyncEvents(
    requireTestValue(testDatabaseUrl),
    events,
  );
  const identity = new IdentityService(
    {
      verify: (secret) =>
        Promise.resolve(secret === 'fixture' ? { id: userId, email } : null),
    },
    new DrizzleIdentityRepository(db),
  );
  const app = await testApplication(StreamFixture, [
    [IdentityService, identity],
    [SyncEvents, events],
    [SyncEventSource, source],
  ]);
  const abort = new AbortController();
  try {
    await db.execute(
      sql`insert into users(id,email,password_hash) values (${userId}::uuid,${email},'unused-fixture-hash')`,
    );
    await db.execute(
      sql`insert into shops(country_code, id,name,slug) values ('ES', ${shopId}::uuid,'Stream fixture',${shopId})`,
    );
    await db.execute(
      sql`insert into shop_members(shop_id,user_id,role) values (${shopId}::uuid,${userId}::uuid,'member')`,
    );
    await app.listen(0, '127.0.0.1');
    const url = new URL(app.get(StreamFixture).path, await app.getUrl());
    const headers = {
      cookie: '__Host-neuton-session=fixture',
      'x-shop-id': shopId,
    };
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
    const stream = await fetch(url, { headers, signal });
    assert.equal(stream.status, 200);
    const reader = requireTestValue(stream.body).getReader();
    const hint = 'event: reconcile\ndata: {}\n\n';
    assert.equal(await readFrame(reader), hint);
    const recipeId = randomUUID();
    await db.execute(
      sql`insert into recipes(id,shop_id,name) values (${recipeId}::uuid,${shopId}::uuid,'First stream change')`,
    );
    assert.equal(await readFrame(reader), hint);
    await db.execute(
      sql`delete from shop_members where shop_id=${shopId}::uuid and user_id=${userId}::uuid`,
    );
    await db.execute(
      sql`update recipes set name='Second stream change' where id=${recipeId}::uuid`,
    );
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
  if (enableTimers)
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const frames: string[] = [];
  const http = express();
  const request = Object.assign(http.request, {
    headers: { cookie: '__Host-neuton-session=fixture' },
  });
  const response = Object.assign(http.response, {
    set: () => http.response,
    flushHeaders() {
      return undefined;
    },
    write(frame: string): boolean {
      frames.push(frame);
      return true;
    },
    end: t.mock.fn(() => http.response),
  });
  const fixtureActor = actorFor();
  const actor = {
    ...fixtureActor,
    shop: { ...fixtureActor.shop, id: 'shop-a' },
    user: { ...fixtureActor.user, id: 'user-a' },
  };
  const resolve = t.mock.fn(() => Promise.resolve(actor));
  const identity = new IdentityService(
    { verify: () => Promise.resolve(null) },
    new DrizzleIdentityRepository(testDatabase({})),
  );
  identity.resolve = resolve;
  const events = new SyncEvents();
  const controller = new SyncEventsController(
    events,
    {
      ready: () => Promise.resolve(undefined),
      close: () => Promise.resolve(undefined),
    },
    identity,
  );
  await controller.stream(actor, request, response);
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
  assert.deepEqual(h.frames, [
    'event: reconcile\ndata: {}\n\n',
    'event: reconcile\ndata: {}\n\n',
  ]);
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
  assert.deepEqual(h.frames, [
    'event: reconcile\ndata: {}\n\n',
    ': heartbeat\n\n',
  ]);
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
  h.resolve.mock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          resolve(h.actor);
        };
      }),
  );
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
  h.resolve.mock.mockImplementation(() =>
    asyncTestResult(() => {
      throw forbidden('Revoked');
    }),
  );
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
  h.resolve.mock.mockImplementation(() =>
    asyncTestResult(() => {
      throw forbidden('Revoked');
    }),
  );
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
