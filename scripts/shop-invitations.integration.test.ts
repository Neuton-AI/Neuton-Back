import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import request from 'supertest';
import { z } from 'zod';
import type { HttpOptions } from '../src/http/application.js';
import { readIdentityTestCookies } from './support/identityTestCookies.js';
import { waitForBlockedTransactions } from './support/postgresLocks.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const origin = 'https://app.example.test';
process.env.APP_ORIGIN = origin;
const outgoingPath = '/api/v1/shop/team/invitations';
const inboxPath = '/api/v1/shop-invitations';
const readPath = `${inboxPath}/read`;
const rosterPath = '/api/v1/shop/team/members';

async function setShopPlan(
  connection: ReturnType<typeof postgres>,
  shopId: string,
  plan: 'free' | 'solo' | 'team',
  accessUntil: Date | null = null,
) {
  await connection`
    INSERT INTO shop_billing (shop_id, plan, access_until)
    VALUES (${shopId}, ${plan}, ${accessUntil})
    ON CONFLICT (shop_id) DO UPDATE
    SET plan = EXCLUDED.plan, access_until = EXCLUDED.access_until
  `;
}

function cookieFrom(response: request.Response, name: string) {
  const cookies = readIdentityTestCookies(response.headers['set-cookie']);
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `Expected ${name} cookie`);
  return requireTestValue(cookie.split(';')[0]);
}

function responseArray(body: unknown, field: string): unknown[] {
  return z.array(z.unknown()).parse(readTestResponseField(body, field));
}

async function invitationFixture(observe?: HttpOptions['observe']) {
  const { AppModule } = await import('../src/app.js');
  const { testApplication } = await import('./support/httpClient.js');
  const app = await testApplication(AppModule, [], {
    origins: [origin],
    observe,
  });
  await app.listen(0, '127.0.0.1');
  const api = request(app.getHttpServer());
  const getProof = (cookie = '') =>
    api
      .post('/api/v1/auth/csrf')
      .set({ Origin: origin, Cookie: cookie })
      .expect(200);
  async function account(name: string) {
    const email = `${randomUUID()}@example.test`;
    const context = await getProof();
    const created = await api
      .post('/api/v1/auth/signup')
      .set({
        Origin: origin,
        Cookie: cookieFrom(context, '__Host-neuton-context'),
        'X-CSRF-Token': z
          .string()
          .parse(readTestResponseField(context.body, 'token')),
      })
      .send({ email, password: 'testpass10', fullName: name })
      .expect(201);
    const Cookie = cookieFrom(created, '__Host-neuton-session');
    const proof = await getProof(Cookie);
    return {
      id: z.string().parse(readTestResponseField(created.body, 'user', 'id')),
      email,
      headers: {
        Origin: origin,
        Cookie,
        'X-CSRF-Token': z
          .string()
          .parse(readTestResponseField(proof.body, 'token')),
      },
    };
  }
  async function shop(
    owner: Awaited<ReturnType<typeof account>>,
    name: string,
  ) {
    const result = await api
      .post('/api/v1/shops')
      .set(owner.headers)
      .send({ name, countryCode: 'IL' })
      .expect(201);
    return z.string().parse(readTestResponseField(result.body, 'shop', 'id'));
  }
  return { app, api, account, shop };
}

test('a committed invitation reaches only the connected recipient, without an active shop', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30_000,
}, async (t) => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const abort = new AbortController();
  try {
    const [owner, recipient, other] = await Promise.all([
      account('Live invite owner'),
      account('Live invite recipient'),
      account('Other account'),
    ]);
    const shopId = await shop(owner, 'Live invitations');
    await setShopPlan(connection, shopId, 'team');
    const address = app.getHttpServer().address();
    assert.ok(typeof address === 'object' && address !== null);
    const { port } = address;
    const url = `http://127.0.0.1:${port}${inboxPath}/events`;
    assert.equal((await fetch(url)).status, 401);
    const openStream = async (Cookie: string) => {
      const response = await fetch(url, {
        headers: { Cookie },
        signal: abort.signal,
      });
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get('content-type') ?? '',
        /text\/event-stream/,
      );
      const reader: ReadableStreamDefaultReader<Uint8Array> = requireTestValue(
        response.body,
      ).getReader();
      const read = async () => {
        const frame = await reader.read();
        return new TextDecoder().decode(frame.done ? undefined : frame.value);
      };
      assert.equal(await read(), 'event: invitations-changed\ndata: {}\n\n');
      return read;
    };
    const [readRecipient, readOther] = await Promise.all([
      openStream(recipient.headers.Cookie),
      openStream(other.headers.Cookie),
    ]);
    t.mock.method(Math, 'random', () => 0);
    const otherEvent = readOther().catch(() => undefined);
    await api
      .post(outgoingPath)
      .set({ ...owner.headers, 'x-shop-id': shopId })
      .send({ email: recipient.email, offeredRole: 'member' })
      .expect(201);
    assert.equal(
      await readRecipient(),
      'event: invitations-changed\ndata: {}\n\n',
    );
    const inbox = await api.get(inboxPath).set(recipient.headers).expect(200);
    assert.equal(
      readTestResponseField(inbox.body, 'invitations', 0, 'shopId'),
      shopId,
    );
    assert.equal(
      readTestResponseField(inbox.body, 'invitations', 0, 'readAt'),
      null,
    );
    assert.equal(
      await Promise.race([otherEvent, delay(400, 'no event')]),
      'no event',
    );
  } finally {
    abort.abort();
    await app.close();
    await connection.end();
  }
});

test('invitation storage enforces pending uniqueness, allowed roles and tenant deletion rules', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const shopId = randomUUID();
  const inviteeId = randomUUID();
  const otherId = randomUUID();
  try {
    await connection.begin(async (tx) => {
      await tx`INSERT INTO shops (id, country_code, name, slug)
        VALUES (${shopId}, 'ES', 'Invitation storage', ${shopId})`;
      await tx`INSERT INTO users (id, email)
        VALUES (${inviteeId}, ${`${inviteeId}@example.test`}), (${otherId}, ${`${otherId}@example.test`})`;

      const insertInvite = (
        sql: typeof tx,
        recipientId: string,
        role = 'member',
      ) => sql`
        INSERT INTO shop_invitations (shop_id, recipient_id, offered_role)
        VALUES (${shopId}, ${recipientId}, ${role}) RETURNING status, read_at, resolved_at
      `;
      const [pending] = await insertInvite(tx, inviteeId);
      assert.deepEqual(pending, {
        status: 'pending',
        read_at: null,
        resolved_at: null,
      });
      await assert.rejects(
        tx.savepoint((sql) => insertInvite(sql, inviteeId, 'admin')),
        { code: '23505' },
      );
      await assert.rejects(
        tx.savepoint((sql) => insertInvite(sql, otherId, 'owner')),
        { code: '23514' },
      );
      await tx`UPDATE shop_invitations SET status = 'declined', resolved_at = now()
        WHERE shop_id = ${shopId} AND recipient_id = ${inviteeId}`;
      await insertInvite(tx, inviteeId, 'admin');
      await insertInvite(tx, otherId);

      await tx`DELETE FROM users WHERE id = ${inviteeId}`;
      const remaining = await tx<{ recipient_id: string }[]>`
        SELECT recipient_id FROM shop_invitations WHERE shop_id = ${shopId}`;
      assert.deepEqual(
        remaining.map((row) => row.recipient_id),
        [otherId],
      );
      await tx`DELETE FROM shops WHERE id = ${shopId}`;
      const afterShopDelete =
        await tx`SELECT id FROM shop_invitations WHERE shop_id = ${shopId}`;
      assert.equal(afterShopDelete.length, 0);
      await tx`DELETE FROM users WHERE id = ${otherId}`;
    });
  } finally {
    await connection.end();
  }
});

test('all roles can see the active shop roster including the Owner', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Roster Owner');
    const admin = await account('Alex Admin');
    const member = await account('Maya Member');
    const otherOwner = await account('Other Shop Owner');
    const otherMember = await account('Other Shop Member');
    const shopId = await shop(owner, 'Roster Shop');
    const otherShopId = await shop(otherOwner, 'Other Roster Shop');
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES
      (${shopId}, ${admin.id}, 'admin'), (${shopId}, ${member.id}, 'member'),
      (${otherShopId}, ${otherMember.id}, 'member')`;
    const roster = (actor: typeof owner, scope = shopId) =>
      api.get(rosterPath).set({ ...actor.headers, 'X-Shop-Id': scope });
    await api.get(rosterPath).set('X-Shop-Id', shopId).expect(401);
    const adminRoster = await roster(admin).expect(200);
    const memberRoster = await roster(member).expect(200);
    await roster(owner, otherShopId).expect(403);
    const response = await roster(owner)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    assert.deepEqual(adminRoster.body, response.body);
    assert.deepEqual(memberRoster.body, response.body);
    const memberships = await connection<{ id: string; user_id: string }[]>`
      SELECT id, user_id FROM shop_members WHERE shop_id = ${shopId}
    `;
    assert.deepEqual(response.body, {
      members: [
        {
          id: memberships.find((row) => row.user_id === owner.id)?.id,
          fullName: 'Roster Owner',
          email: owner.email,
          role: 'owner',
        },
        {
          id: memberships.find((row) => row.user_id === admin.id)?.id,
          fullName: 'Alex Admin',
          email: admin.email,
          role: 'admin',
        },
        {
          id: memberships.find((row) => row.user_id === member.id)?.id,
          fullName: 'Maya Member',
          email: member.email,
          role: 'member',
        },
      ],
    });
  } finally {
    await app.close();
    await connection.end();
  }
});

test('only the selected shop owner can change teammate roles, and existing sessions use the new permissions', {
  skip: skipWithoutDisposableDatabase,
  timeout: 45000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Role Shop Owner');
    const member = await account('Role Shop Member');
    const admin = await account('Role Shop Admin');
    const shopId = await shop(owner, 'Role Shop');
    const otherShopId = await shop(owner, 'Independent Role Shop');
    const memberships = await connection<
      { id: string; shop_id: string; user_id: string }[]
    >`
      INSERT INTO shop_members (shop_id, user_id, role) VALUES
        (${shopId}, ${member.id}, 'member'), (${shopId}, ${admin.id}, 'admin'),
        (${otherShopId}, ${member.id}, 'member')
      RETURNING id, shop_id, user_id
    `;
    const target = requireTestValue(
      memberships.find(
        (item) => item.shop_id === shopId && item.user_id === member.id,
      ),
    );
    const [ownerMembership] = await connection<{ id: string }[]>`
      SELECT id FROM shop_members WHERE shop_id = ${shopId} AND user_id = ${owner.id}
    `;
    const endpoint = (id = target.id) => `${rosterPath}/${id}`;
    const change = (
      actor: typeof owner,
      role: string,
      scope = shopId,
      id = target.id,
    ) =>
      api
        .patch(endpoint(id))
        .set({ ...actor.headers, 'X-Shop-Id': scope })
        .send({ role });
    const editSettings = (scope = shopId) =>
      api
        .patch('/api/v1/shop')
        .set({ ...member.headers, 'X-Shop-Id': scope })
        .send({ targetProfitMargin: 42 });
    const readSettings = (scope = shopId) =>
      api.get('/api/v1/shop').set({ ...member.headers, 'X-Shop-Id': scope });

    await api
      .patch(endpoint())
      .set('X-Shop-Id', shopId)
      .send({ role: 'admin' })
      .expect(401);
    await api
      .patch(endpoint())
      .set({
        Origin: origin,
        Cookie: owner.headers.Cookie,
        'X-Shop-Id': shopId,
      })
      .send({ role: 'admin' })
      .expect(403);
    await change(admin, 'admin').expect(403);
    await change(member, 'admin').expect(403);
    await change(owner, 'owner').expect(400);
    await change(
      owner,
      'admin',
      shopId,
      requireTestValue(ownerMembership).id,
    ).expect(404);
    await change(owner, 'admin', otherShopId).expect(404);
    await editSettings().expect(403);
    await readSettings().expect(403);

    await change(owner, 'admin').expect(204);
    await change(owner, 'admin').expect(204);
    await readSettings().expect(200);
    await editSettings().expect(403);
    await editSettings(otherShopId).expect(403);
    await readSettings(otherShopId).expect(403);
    await change(owner, 'member').expect(204);
    await readSettings().expect(403);
    await api
      .get('/api/v1/orders')
      .set({ ...member.headers, 'X-Shop-Id': shopId })
      .expect(200);
    const roleEvents = await connection<
      { metadata: { previousRole: string; role: string } }[]
    >`
      SELECT metadata FROM audit_logs WHERE shop_id = ${shopId} AND resource_id = ${target.id}
        AND event_type = 'SHOP_MEMBER_ROLE_CHANGED'
    `;
    assert.deepEqual(
      roleEvents
        .map(({ metadata }) => [metadata.previousRole, metadata.role])
        .sort(),
      [
        ['admin', 'member'],
        ['member', 'admin'],
      ],
    );
  } finally {
    await app.close();
    await connection.end();
  }
});

test('owner removal revokes existing access only in the selected shop and allows a new invitation', {
  skip: skipWithoutDisposableDatabase,
  timeout: 45000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Removal Owner');
    const teammate = await account('Removed Teammate');
    const shopId = await shop(owner, 'Removal Shop');
    await setShopPlan(connection, shopId, 'team');
    const otherShopId = await shop(teammate, 'Teammate Own Shop');
    const ownerHeaders = { ...owner.headers, 'X-Shop-Id': shopId };
    const teammateHeaders = { ...teammate.headers, 'X-Shop-Id': shopId };
    const send = () =>
      api
        .post(outgoingPath)
        .set(ownerHeaders)
        .send({ email: teammate.email, offeredRole: 'admin' })
        .expect(201);
    const firstInvite = z
      .string()
      .parse(readTestResponseField((await send()).body, 'invitation', 'id'));
    await api
      .post(`${inboxPath}/${firstInvite}/accept`)
      .set(teammate.headers)
      .expect(200);
    const roster = await api.get(rosterPath).set(ownerHeaders).expect(200);
    const members = z
      .array(z.object({ id: z.string(), role: z.string() }))
      .parse(readTestResponseField(roster.body, 'members'));
    const { id: membershipId } = requireTestValue(
      members.find(({ role }) => role === 'admin'),
    );
    const endpoint = `${rosterPath}/${membershipId}`;
    const [ownerMembership] = await connection<{ id: string }[]>`
      SELECT id FROM shop_members WHERE shop_id = ${shopId} AND user_id = ${owner.id}
    `;

    await api.get('/api/v1/shop').set(teammateHeaders).expect(200);
    await api.delete(endpoint).set('X-Shop-Id', shopId).expect(401);
    await api
      .delete(endpoint)
      .set({
        Origin: origin,
        Cookie: owner.headers.Cookie,
        'X-Shop-Id': shopId,
      })
      .expect(403);
    await api.delete(endpoint).set(teammateHeaders).expect(403);
    await api
      .delete(`${rosterPath}/${requireTestValue(ownerMembership).id}`)
      .set(ownerHeaders)
      .expect(404);
    await api
      .delete(endpoint)
      .set(ownerHeaders)
      .expect('Cache-Control', 'no-store')
      .expect(204);
    await api.delete(endpoint).set(ownerHeaders).expect(404);
    await api
      .patch(endpoint)
      .set(ownerHeaders)
      .send({ role: 'member' })
      .expect(404);
    await api.get('/api/v1/shop').set(teammateHeaders).expect(403);
    await api
      .get('/api/v1/shop')
      .set({ ...teammateHeaders, 'X-Shop-Id': otherShopId })
      .expect(200);
    const session = await api
      .get('/api/v1/session')
      .set(teammate.headers)
      .expect(200);
    const remaining = z
      .array(
        z.object({
          shop: z.object({ id: z.string() }),
          role: z.string(),
        }),
      )
      .parse(readTestResponseField(session.body, 'memberships'));
    assert.deepEqual(
      remaining.map((item) => [item.shop.id, item.role]),
      [[otherShopId, 'owner']],
    );
    await api
      .post(`${inboxPath}/${firstInvite}/accept`)
      .set(teammate.headers)
      .expect(409);
    assert.notEqual(
      readTestResponseField((await send()).body, 'invitation', 'id'),
      firstInvite,
    );
    const audit = await connection<{ metadata: object }[]>`
      SELECT metadata FROM audit_logs WHERE shop_id = ${shopId} AND resource_id = ${membershipId}
        AND event_type = 'SHOP_MEMBER_REMOVED'
    `;
    assert.deepEqual(
      [...audit],
      [{ metadata: { memberUserId: teammate.id, previousRole: 'admin' } }],
    );
  } finally {
    await app.close();
    await connection.end();
  }
});

test('Admin removal follows the locked target role during concurrent Owner promotion', {
  skip: skipWithoutDisposableDatabase,
  timeout: 45000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Promotion Owner');
    const admin = await account('Removal Admin');
    const member = await account('Removal Member');
    const firstTarget = await account('Promotion First');
    const secondTarget = await account('Removal First');
    const shopId = await shop(owner, 'Promotion Race Shop');
    const memberships = await connection<{ id: string; user_id: string }[]>`
      INSERT INTO shop_members (shop_id, user_id, role) VALUES
        (${shopId}, ${admin.id}, 'admin'), (${shopId}, ${firstTarget.id}, 'member'), (${shopId}, ${secondTarget.id}, 'member')
      RETURNING id, user_id
    `;
    const adminMembership = memberships.find(
      ({ user_id }) => user_id === admin.id,
    );
    const firstMembership = memberships.find(
      ({ user_id }) => user_id === firstTarget.id,
    );
    const secondMembership = memberships.find(
      ({ user_id }) => user_id === secondTarget.id,
    );
    assert.ok(adminMembership && firstMembership && secondMembership);
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES (${shopId}, ${member.id}, 'member')`;
    const remove = (actor: typeof owner, id: string) =>
      api
        .delete(`${rosterPath}/${id}`)
        .set({ ...actor.headers, 'X-Shop-Id': shopId });
    const change = (
      actor: typeof owner,
      id: string,
      role: 'admin' | 'member',
    ) =>
      api
        .patch(`${rosterPath}/${id}`)
        .set({ ...actor.headers, 'X-Shop-Id': shopId })
        .send({ role });
    await change(admin, adminMembership.id, 'member').expect(403);
    await change(admin, firstMembership.id, 'member').expect(403);
    await remove(member, firstMembership.id).expect(403);
    await remove(admin, adminMembership.id).expect(403);

    for (const [promoteFirst, { id }] of [
      [true, firstMembership],
      [false, secondMembership],
    ] as const) {
      const promote = () => change(owner, id, 'admin');
      const removeTarget = () => remove(admin, id);
      const first = promoteFirst ? promote : removeTarget;
      const second = promoteFirst ? removeTarget : promote;
      const queued = await connection.begin(async (tx) => {
        const [blocker] = await tx<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid FROM shops WHERE id = ${shopId} FOR UPDATE`;
        assert.ok(blocker);
        const winner = first().then((response) => response.status);
        await waitForBlockedTransactions(connection, blocker.pid, 1);
        const loser = second().then((response) => response.status);
        await waitForBlockedTransactions(connection, blocker.pid, 2);
        return { winner, loser };
      });
      assert.deepEqual(await Promise.all([queued.winner, queued.loser]), [
        204,
        promoteFirst ? 403 : 404,
      ]);
      const rows = await connection<
        { role: string }[]
      >`SELECT role FROM shop_members WHERE id = ${id}`;
      assert.deepEqual(
        rows.map(({ role }) => role),
        promoteFirst ? ['admin'] : [],
      );
      const audit = await connection<
        {
          event_type: string;
          user_id: string;
          metadata: { previousRole: string; role?: string };
        }[]
      >`
        SELECT event_type, user_id, metadata FROM audit_logs WHERE shop_id = ${shopId} AND resource_id = ${id}
      `;
      assert.equal(audit.length, 1);
      const entry = requireTestValue(audit[0]);
      if (promoteFirst) {
        assert.equal(entry.event_type, 'SHOP_MEMBER_ROLE_CHANGED');
        assert.equal(entry.user_id, owner.id);
        assert.equal(entry.metadata.previousRole, 'member');
        assert.equal(entry.metadata.role, 'admin');
      } else {
        assert.equal(entry.event_type, 'SHOP_MEMBER_REMOVED');
        assert.equal(entry.user_id, admin.id);
        assert.equal(entry.metadata.previousRole, 'member');
      }
    }
    await remove(admin, firstMembership.id).expect(403);
    await remove(owner, firstMembership.id).expect(204);
  } finally {
    await app.close();
    await connection.end();
  }
});

test('account search is removed, invitations require an active team plan, and rate limiting + null fullName apply', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Gated Owner');
    const member = await account('Gated Member');
    const recipient = await account('Secret Full Name');
    const shopId = await shop(owner, 'Plan Gated Shop');
    const ownerHeaders = { ...owner.headers, 'X-Shop-Id': shopId };
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES (${shopId}, ${member.id}, 'member')`;

    // Deleted endpoint must return 404
    await api
      .post('/api/v1/shop/team/accounts/search')
      .set(ownerHeaders)
      .send({ query: recipient.email, page: 1 })
      .expect(404);

    // Free shop -> 403 TEAM_PLAN_REQUIRED
    const freeAttempt = await api
      .post(outgoingPath)
      .set(ownerHeaders)
      .send({ email: recipient.email, offeredRole: 'member' })
      .expect(403);
    assert.equal(
      readTestResponseField(freeAttempt.body, 'error', 'code'),
      'TEAM_PLAN_REQUIRED',
    );

    // Solo shop -> 403 TEAM_PLAN_REQUIRED
    await setShopPlan(connection, shopId, 'solo');
    const soloAttempt = await api
      .post(outgoingPath)
      .set(ownerHeaders)
      .send({ email: recipient.email, offeredRole: 'member' })
      .expect(403);
    assert.equal(
      readTestResponseField(soloAttempt.body, 'error', 'code'),
      'TEAM_PLAN_REQUIRED',
    );

    // Expired team entitlement -> 403 TEAM_PLAN_REQUIRED
    await setShopPlan(
      connection,
      shopId,
      'team',
      new Date(Date.now() - 60_000),
    );
    const expiredAttempt = await api
      .post(outgoingPath)
      .set(ownerHeaders)
      .send({ email: recipient.email, offeredRole: 'member' })
      .expect(403);
    assert.equal(
      readTestResponseField(expiredAttempt.body, 'error', 'code'),
      'TEAM_PLAN_REQUIRED',
    );

    // Active team entitlement -> succeeds with normalized email and fullName: null
    await setShopPlan(
      connection,
      shopId,
      'team',
      new Date(Date.now() + 3_600_000),
    );
    const created = await api
      .post(outgoingPath)
      .set(ownerHeaders)
      .send({
        email: `  ${recipient.email.toUpperCase()}  `,
        offeredRole: 'member',
      })
      .expect(201);
    const inviteId = z
      .string()
      .parse(readTestResponseField(created.body, 'invitation', 'id'));
    assert.equal(
      readTestResponseField(created.body, 'invitation', 'fullName'),
      null,
    );
    assert.equal(
      readTestResponseField(created.body, 'invitation', 'email'),
      recipient.email,
    );

    // Downgraded solo shop can still view roster, view/cancel pending invites, and let members leave
    await setShopPlan(connection, shopId, 'solo');
    await api.get(rosterPath).set(ownerHeaders).expect(200);
    const outgoing = await api.get(outgoingPath).set(ownerHeaders).expect(200);
    assert.equal(
      readTestResponseField(outgoing.body, 'invitations', 0, 'fullName'),
      null,
    );
    await api
      .delete(`${outgoingPath}/${inviteId}`)
      .set(ownerHeaders)
      .expect(204);
    await api
      .post('/api/v1/shop/team/leave')
      .set({ ...member.headers, 'X-Shop-Id': shopId })
      .expect(204);

    // Per-user rate limit (10 / 15m): owner already made 4 calls above; 6 more succeed/404, 11th returns 429
    await setShopPlan(connection, shopId, 'team');
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await api
        .post(outgoingPath)
        .set(ownerHeaders)
        .send({
          email: `missing-${attempt}@example.test`,
          offeredRole: 'member',
        })
        .expect(404);
    }
    const rateLimited = await api
      .post(outgoingPath)
      .set(ownerHeaders)
      .send({ email: 'missing-over-limit@example.test', offeredRole: 'member' })
      .expect(429);
    assert.equal(
      readTestResponseField(rateLimited.body, 'error', 'code'),
      'RATE_LIMIT_EXCEEDED',
    );
    assert.ok(Number(rateLimited.headers['retry-after']) >= 1);
  } finally {
    await app.close();
    await connection.end();
  }
});

test('Admin and Owner can list both pending invitation roles only in their active shop', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Shop Owner');
    const admin = await account('Existing Admin');
    const member = await account('Existing Member');
    const recipient = await account('Invite Recipient');
    const memberRecipient = await account('Member Invite Recipient');
    const foreignOwner = await account('Foreign Owner');
    const shopId = await shop(owner, 'Inviting Shop');
    const otherShopId = await shop(foreignOwner, 'Other Inviting Shop');
    await setShopPlan(connection, shopId, 'team');
    await setShopPlan(connection, otherShopId, 'team');
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES
      (${shopId}, ${admin.id}, 'admin'), (${shopId}, ${member.id}, 'member')`;

    const send = (
      actor: typeof owner,
      email: string,
      offeredRole: string,
      scope = shopId,
    ) =>
      api
        .post(outgoingPath)
        .set({ ...actor.headers, 'X-Shop-Id': scope })
        .send({ email, offeredRole });
    const list = (actor: typeof owner, scope = shopId) =>
      api.get(outgoingPath).set({ ...actor.headers, 'X-Shop-Id': scope });

    await api.get(outgoingPath).set('X-Shop-Id', shopId).expect(401);
    await api
      .post(outgoingPath)
      .set({
        Origin: origin,
        Cookie: owner.headers.Cookie,
        'X-Shop-Id': shopId,
      })
      .send({ email: recipient.email, offeredRole: 'admin' })
      .expect(403);
    for (const nonOwner of [member, foreignOwner]) {
      await send(nonOwner, recipient.email, 'member').expect(403);
    }
    await send(admin, recipient.email, 'admin').expect(403);
    await list(member).expect(403);
    await list(foreignOwner).expect(403);
    await list(owner, otherShopId).expect(403);
    await list(admin, otherShopId).expect(403);
    await send(owner, recipient.email, 'admin', otherShopId).expect(403);
    await send(owner, member.email, 'admin').expect(409);
    await send(owner, recipient.email, 'owner').expect(400);
    await send(owner, `missing-${randomUUID()}@example.test`, 'member').expect(
      404,
    );

    const attempts = await Promise.all([
      send(owner, recipient.email, 'admin'),
      send(owner, recipient.email, 'admin'),
    ]);
    assert.deepEqual(
      attempts.map((response) => response.status).sort(),
      [201, 409],
    );
    const created = requireTestValue(
      attempts.find((response) => response.status === 201),
    );
    const roster = await list(owner)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    const invite = readTestResponseField(roster.body, 'invitations', 0);
    assert.equal(
      readTestResponseField(roster.body, 'invitations', 'length'),
      1,
    );
    assert.deepEqual(invite, {
      id: readTestResponseField(created.body, 'invitation', 'id'),
      recipientId: recipient.id,
      offeredRole: 'admin',
      fullName: null,
      email: recipient.email,
      createdAt: readTestResponseField(created.body, 'invitation', 'createdAt'),
    });
    await send(owner, memberRecipient.email, 'member').expect(201);
    const ownerList = await list(owner).expect(200);
    const adminList = await list(admin).expect(200);
    assert.deepEqual(adminList.body, ownerList.body);
    assert.deepEqual(
      responseArray(adminList.body, 'invitations')
        .map((row) => readTestResponseField(row, 'offeredRole'))
        .sort(),
      ['admin', 'member'],
    );
    const cancel = (actor: typeof owner, id: string) =>
      api
        .delete(`${outgoingPath}/${id}`)
        .set({ ...actor.headers, 'X-Shop-Id': shopId });
    const memberOffer = responseArray(ownerList.body, 'invitations').find(
      (row) => readTestResponseField(row, 'offeredRole') === 'member',
    );
    const memberOfferId = z
      .string()
      .parse(readTestResponseField(memberOffer, 'id'));
    const inviteId = z.string().parse(readTestResponseField(invite, 'id'));
    await cancel(member, memberOfferId).expect(403);
    await cancel(admin, inviteId).expect(403);
    await cancel(admin, memberOfferId).expect(204);
    await cancel(admin, memberOfferId).expect(409);
    const delegated = await send(admin, memberRecipient.email, 'member').expect(
      201,
    );
    assert.equal(
      readTestResponseField(delegated.body, 'invitation', 'offeredRole'),
      'member',
    );
    await cancel(
      owner,
      z
        .string()
        .parse(readTestResponseField(delegated.body, 'invitation', 'id')),
    ).expect(204);
    const afterCancellation = await list(owner).expect(200);
    assert.deepEqual(
      readTestResponseField(afterCancellation.body, 'invitations'),
      [invite],
    );

    const queued = await connection.begin(async (tx) => {
      const [blocker] = await tx<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid FROM shops WHERE id = ${shopId} FOR UPDATE`;
      assert.ok(blocker);
      const attempt = send(admin, memberRecipient.email, 'member').then(
        (response) => response.status,
      );
      await waitForBlockedTransactions(connection, blocker.pid, 1);
      await tx`UPDATE shop_members SET role = 'member' WHERE shop_id = ${shopId} AND user_id = ${admin.id}`;
      return { attempt };
    });
    assert.equal(await queued.attempt, 403);
    assert.deepEqual(
      readTestResponseField(
        (await list(owner).expect(200)).body,
        'invitations',
      ),
      [invite],
    );
    await send(foreignOwner, recipient.email, 'member', otherShopId).expect(
      201,
    );
    const otherList = await list(foreignOwner, otherShopId).expect(200);
    assert.deepEqual(
      responseArray(otherList.body, 'invitations').map((row) =>
        readTestResponseField(row, 'offeredRole'),
      ),
      ['member'],
    );
    assert.equal(
      (
        await connection`SELECT id FROM shop_members WHERE user_id = ${recipient.id}`
      ).length,
      0,
    );
  } finally {
    await app.close();
    await connection.end();
  }
});

test('reading displayed invitations affects only the signed-in recipient and preserves the first read time', {
  skip: skipWithoutDisposableDatabase,
  timeout: 45000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Read State Owner');
    const recipient = await account('Zero Shop Reader');
    const unrelated = await account('Other Recipient');
    const firstShopId = await shop(owner, 'First Shop');
    const secondShopId = await shop(owner, 'Second Shop');
    await setShopPlan(connection, firstShopId, 'team');
    await setShopPlan(connection, secondShopId, 'team');
    const send = async (shopId: string, email: string) => {
      const result = await api
        .post(outgoingPath)
        .set({ ...owner.headers, 'X-Shop-Id': shopId })
        .send({ email, offeredRole: 'member' })
        .expect(201);
      return z
        .string()
        .parse(readTestResponseField(result.body, 'invitation', 'id'));
    };
    const firstId = await send(firstShopId, recipient.email);
    const foreignId = await send(firstShopId, unrelated.email);
    const read = (invitationIds: string[]) =>
      api.post(readPath).set(recipient.headers).send({ invitationIds });
    const inbox = () => api.get(inboxPath).set(recipient.headers).expect(200);
    const readInbox = async () =>
      z
        .array(
          z.object({
            id: z.string(),
            readAt: z.string().nullable(),
          }),
        )
        .parse(readTestResponseField((await inbox()).body, 'invitations'));
    const [displayed] = await readInbox();
    assert.ok(displayed);
    assert.equal(displayed.id, firstId);
    assert.equal(displayed.readAt, null);
    const lateId = await send(secondShopId, recipient.email);

    await api
      .post(readPath)
      .send({ invitationIds: [firstId] })
      .expect(401);
    await api
      .post(readPath)
      .set({ Origin: origin, Cookie: recipient.headers.Cookie })
      .send({ invitationIds: [firstId] })
      .expect(403);
    await read([]).expect(400);
    await read(['invalid']).expect(400);
    await read(Array.from({ length: 101 }, () => firstId)).expect(400);
    await read([firstId, foreignId, randomUUID()])
      .expect('Cache-Control', 'no-store')
      .expect(204);
    const afterRead = await readInbox();
    const firstReadAt = afterRead.find((item) => item.id === firstId)?.readAt;
    assert.ok(firstReadAt && Number.isFinite(Date.parse(firstReadAt)));
    assert.equal(afterRead.find((item) => item.id === lateId)?.readAt, null);
    assert.equal(
      readTestResponseField(
        (await api.get(inboxPath).set(unrelated.headers).expect(200)).body,
        'invitations',
        0,
        'readAt',
      ),
      null,
    );

    await read([firstId, firstId]).expect(204);
    const repeated = await readInbox();
    assert.equal(
      repeated.find((item) => item.id === firstId)?.readAt,
      firstReadAt,
    );

    await api
      .delete(`${outgoingPath}/${lateId}`)
      .set({ ...owner.headers, 'X-Shop-Id': secondShopId })
      .expect(204);
    await read([lateId]).expect(204);
    const [closed] = await connection<
      { status: string; read_at: Date | null }[]
    >`
      SELECT status, read_at FROM shop_invitations WHERE id = ${lateId}
    `;
    assert.deepEqual(closed, { status: 'canceled', read_at: null });
    assert.deepEqual(
      readTestResponseField(
        (await api.get('/api/v1/session').set(recipient.headers).expect(200))
          .body,
        'memberships',
      ),
      [],
    );
  } finally {
    await app.close();
    await connection.end();
  }
});

test('invitations resolve once across shop management and zero-shop recipient routes', {
  skip: skipWithoutDisposableDatabase,
  timeout: 45000,
}, async () => {
  const { app, api, account, shop } = await invitationFixture();
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Inviting Owner');
    const recipient = await account('Zero Shop Recipient');
    const admin = await account('Invitation Race Admin');
    const outsider = await account('Unrelated Owner');
    const shopId = await shop(owner, 'Invitation Race Shop');
    await setShopPlan(connection, shopId, 'team');
    const otherShopId = await shop(outsider, 'Unrelated Shop');
    const ownerHeaders = { ...owner.headers, 'X-Shop-Id': shopId };
    const adminHeaders = { ...admin.headers, 'X-Shop-Id': shopId };
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES (${shopId}, ${admin.id}, 'admin')`;
    const inbox = (actor: typeof owner) =>
      api.get(inboxPath).set(actor.headers);
    const respond = (
      actor: typeof owner,
      id: string,
      response: 'accept' | 'decline',
    ) => api.post(`${inboxPath}/${id}/${response}`).set(actor.headers);
    const cancel = (id: string, headers = ownerHeaders) =>
      api.delete(`${outgoingPath}/${id}`).set(headers);
    const shopAccess = () =>
      api
        .get('/api/v1/shop')
        .set({ ...recipient.headers, 'X-Shop-Id': shopId });
    const send = async (offeredRole = 'admin') => {
      const response = await api
        .post(outgoingPath)
        .set(ownerHeaders)
        .send({ email: recipient.email, offeredRole })
        .expect(201);
      return z
        .string()
        .parse(readTestResponseField(response.body, 'invitation', 'id'));
    };
    const memberships = () => connection<{ role: string }[]>`
      SELECT role FROM shop_members WHERE shop_id = ${shopId} AND user_id = ${recipient.id}
    `;

    await api.get(inboxPath).expect(401);
    const session = await api
      .get('/api/v1/session')
      .set(recipient.headers)
      .expect(200);
    assert.deepEqual(readTestResponseField(session.body, 'memberships'), []);
    const initialId = await send();
    await shopAccess().expect(403);
    const listing = await inbox(recipient)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    assert.equal(
      readTestResponseField(listing.body, 'invitations', 'length'),
      1,
    );
    assert.deepEqual(readTestResponseField(listing.body, 'invitations', 0), {
      id: initialId,
      shopId,
      shopName: 'Invitation Race Shop',
      offeredRole: 'admin',
      createdAt: readTestResponseField(
        listing.body,
        'invitations',
        0,
        'createdAt',
      ),
      readAt: null,
    });
    assert.deepEqual(
      readTestResponseField(
        (await inbox(outsider).expect(200)).body,
        'invitations',
      ),
      [],
    );
    await respond(outsider, initialId, 'accept').expect(404);
    await respond(outsider, initialId, 'decline').expect(404);
    await cancel(initialId, {
      ...outsider.headers,
      'X-Shop-Id': otherShopId,
    }).expect(404);
    await cancel(initialId, {
      ...outsider.headers,
      'X-Shop-Id': shopId,
    }).expect(403);
    await api
      .post(`${inboxPath}/${initialId}/accept`)
      .set({ Origin: origin, Cookie: recipient.headers.Cookie })
      .expect(403);

    const accepted = await respond(recipient, initialId, 'accept')
      .send({ offeredRole: 'owner' })
      .expect(200);
    assert.deepEqual(readTestResponseField(accepted.body, 'membership'), {
      shopId,
      role: 'admin',
    });
    await shopAccess().expect(200);
    assert.deepEqual(
      (await memberships()).map((row) => row.role),
      ['admin'],
    );
    assert.deepEqual(
      readTestResponseField(
        (await inbox(recipient).expect(200)).body,
        'invitations',
      ),
      [],
    );
    await connection`DELETE FROM shop_members WHERE shop_id = ${shopId} AND user_id = ${recipient.id}`;
    await respond(recipient, initialId, 'accept').expect(409);
    await shopAccess().expect(403);

    const races: {
      competitor: 'decline' | 'cancel';
      acceptFirst: boolean;
      offeredRole: 'admin' | 'member';
      expectedStatus: 'accepted' | 'declined' | 'canceled';
    }[] = [
      {
        competitor: 'decline',
        acceptFirst: true,
        offeredRole: 'admin',
        expectedStatus: 'accepted',
      },
      {
        competitor: 'decline',
        acceptFirst: false,
        offeredRole: 'admin',
        expectedStatus: 'declined',
      },
      {
        competitor: 'cancel',
        acceptFirst: true,
        offeredRole: 'member',
        expectedStatus: 'accepted',
      },
      {
        competitor: 'cancel',
        acceptFirst: false,
        offeredRole: 'member',
        expectedStatus: 'canceled',
      },
    ];
    for (const {
      competitor,
      acceptFirst,
      offeredRole,
      expectedStatus,
    } of races) {
      const id = await send(offeredRole);
      const accept = () => respond(recipient, id, 'accept');
      const close = () =>
        competitor === 'cancel'
          ? cancel(id, adminHeaders)
          : respond(recipient, id, 'decline');
      const first = acceptFirst ? accept : close;
      const second = acceptFirst ? close : accept;
      const queued = await connection.begin(async (tx) => {
        const [blocker] = await tx<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid FROM shops WHERE id = ${shopId} FOR UPDATE`;
        assert.ok(blocker);
        const winner = first().then((response) => response.status);
        await waitForBlockedTransactions(connection, blocker.pid, 1);
        const loser = second().then((response) => response.status);
        await waitForBlockedTransactions(connection, blocker.pid, 2);
        return { winner, loser };
      });
      assert.deepEqual(await Promise.all([queued.winner, queued.loser]), [
        acceptFirst ? 200 : 204,
        409,
      ]);
      const [stored] = await connection<
        { status: string }[]
      >`SELECT status FROM shop_invitations WHERE id = ${id}`;
      assert.equal(stored?.status, expectedStatus);
      const expectedRoles = acceptFirst ? [offeredRole] : [];
      assert.deepEqual(
        (await memberships()).map((row) => row.role),
        expectedRoles,
      );
      const audits = await connection<
        { metadata: { invitationId: string; role: string } }[]
      >`
          SELECT metadata FROM audit_logs
          WHERE shop_id = ${shopId} AND event_type = 'SHOP_INVITATION_ACCEPTED'
            AND metadata->>'invitationId' = ${id}
        `;
      assert.deepEqual(
        audits.map(({ metadata }) => metadata.role),
        expectedRoles,
      );
      assert.deepEqual(
        readTestResponseField(
          (await inbox(recipient).expect(200)).body,
          'invitations',
        ),
        [],
      );
      await connection`DELETE FROM shop_members WHERE shop_id = ${shopId} AND user_id = ${recipient.id}`;
    }
  } finally {
    await app.close();
    await connection.end();
  }
});

test('non-owner members can leave a shop with SHOP_MEMBER_LEFT audit while owners are blocked', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const events: unknown[] = [];
  const { app, api, account, shop } = await invitationFixture((event) =>
    events.push(event),
  );
  const connection = postgres(requireTestValue(testDatabaseUrl));
  try {
    const owner = await account('Leave Owner');
    const admin = await account('Leave Admin');
    const member = await account('Leave Member');
    const shopId = await shop(owner, 'Leave Test Shop');
    const inserted = await connection<{ id: string; user_id: string }[]>`
      INSERT INTO shop_members (shop_id, user_id, role) VALUES
        (${shopId}, ${admin.id}, 'admin'),
        (${shopId}, ${member.id}, 'member')
      RETURNING id, user_id
    `;
    const adminMembership = inserted.find(
      ({ user_id }) => user_id === admin.id,
    );
    const memberMembership = inserted.find(
      ({ user_id }) => user_id === member.id,
    );
    assert.ok(adminMembership && memberMembership);

    const leave = (actor: typeof owner) =>
      api
        .post('/api/v1/shop/team/leave')
        .set({ ...actor.headers, 'X-Shop-Id': shopId });

    await leave(owner).expect(403);
    await leave(member).expect(204);
    await leave(admin).expect(204);

    const remaining = await connection<{ user_id: string; role: string }[]>`
      SELECT user_id, role FROM shop_members WHERE shop_id = ${shopId}
    `;
    assert.deepEqual([...remaining], [{ user_id: owner.id, role: 'owner' }]);

    const audits = await connection<
      {
        event_type: string;
        user_id: string;
        resource_id: string;
        metadata: { memberUserId: string; previousRole: string };
      }[]
    >`
      SELECT event_type, user_id, resource_id, metadata
      FROM audit_logs
      WHERE shop_id = ${shopId} AND event_type = 'SHOP_MEMBER_LEFT'
      ORDER BY created_at ASC
    `;
    assert.deepEqual(
      [...audits],
      [
        {
          event_type: 'SHOP_MEMBER_LEFT',
          user_id: member.id,
          resource_id: memberMembership.id,
          metadata: { memberUserId: member.id, previousRole: 'member' },
        },
        {
          event_type: 'SHOP_MEMBER_LEFT',
          user_id: admin.id,
          resource_id: adminMembership.id,
          metadata: { memberUserId: admin.id, previousRole: 'admin' },
        },
      ],
    );
    assert.ok(events.length >= 2);
  } finally {
    await app.close();
    await connection.end();
  }
});
