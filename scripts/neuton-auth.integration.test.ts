import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { SignJWT } from 'jose';
import { pino } from 'pino';
import postgres from 'postgres';
import request from 'supertest';
import { z } from 'zod';
import { SIGN_IN_LIMITER } from '../src/modules/identity/signin-limiter.js';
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
delete process.env.GOOGLE_CLIENT_ID;

type Browser = { cookie: string; proof: string };

const membershipShape = z.looseObject({
  shop: z.looseObject({ id: z.string() }),
  role: z.string(),
  permissions: z.array(z.string()),
});

function cookieFrom(response: request.Response, name: string) {
  const cookies = readIdentityTestCookies(response.headers['set-cookie']);
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, 'Expected a cookie');
  return requireTestValue(cookie.split(';')[0]);
}

test('cookie auth preserves account/shop access and enforces session ownership and revocation', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const { AppModule } = await import('../src/app.js');
  const { testApplication } = await import('./support/httpClient.js');
  const { sql } = await import('../src/db/client.js');
  const { LoggerImpl } = await import('../src/lib/logger/index.js');
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const lines: { [field: string]: unknown }[] = [];
  const sink = pino(
    { base: null },
    {
      write: (line) => {
        lines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
      },
    },
  );
  let failedWrites = 0;
  let failDelivery = false;
  const logger = new LoggerImpl(
    {
      write: (level, message, meta) => {
        if (failDelivery) {
          failedWrites++;
          throw new Error('Test transport unavailable');
        }
        sink[level](meta, message);
      },
    },
    {},
    'info',
  );
  const securityEvents = () =>
    lines.filter(
      ({ event }) =>
        event === 'session_replaced' ||
        event === 'session_revoked' ||
        event === 'sessions_revoked',
    );
  const app = await testApplication(
    AppModule,
    [
      [
        SIGN_IN_LIMITER,
        {
          reserve: () =>
            Promise.resolve({
              releaseAccount: () => Promise.resolve(undefined),
            }),
        },
      ],
    ],
    { origins: [origin], logger },
  );
  await app.listen(0, '127.0.0.1');
  const api = request(app.getHttpServer());
  const email = `auth-${randomUUID()}@example.test`;
  const otherEmail = `other-${randomUUID()}@example.test`;
  const googleOnlyEmail = `google-${randomUUID()}@example.test`;
  const password = 'testpass10';
  let shopId: string | undefined;
  let foreignShopId: string | undefined;
  const getProof = (cookie = '') =>
    api.post('/api/v1/auth/csrf').set({ Origin: origin, Cookie: cookie });
  const read = (browser: Browser) =>
    api.get('/api/v1/session').set('Cookie', browser.cookie);
  const headers = (browser: Browser) => ({
    Origin: origin,
    Cookie: browser.cookie,
    'X-CSRF-Token': browser.proof,
  });
  async function anonymous() {
    const context = await getProof();
    assert.equal(context.status, 200);
    return {
      cookie: cookieFrom(context, '__Host-neuton-context'),
      proof: z.string().parse(readTestResponseField(context.body, 'token')),
    };
  }
  async function authenticated(response: request.Response) {
    const cookie = cookieFrom(response, '__Host-neuton-session');
    assert.ok(
      readIdentityTestCookies(response.headers['set-cookie']).some(
        (value) =>
          value.startsWith(cookie) &&
          /; Path=\/;.*; HttpOnly; Secure; SameSite=Lax$/.test(value) &&
          !value.includes('Domain='),
      ),
    );
    assert.equal(response.headers['cache-control'], 'no-store');
    const proof = await getProof(cookie);
    assert.equal(proof.status, 200);
    assert.deepEqual((await getProof(cookie)).body, proof.body);
    return {
      cookie,
      proof: z.string().parse(readTestResponseField(proof.body, 'token')),
    };
  }
  const signin = (browser: Browser, candidate = password) =>
    api
      .post('/api/v1/auth/signin')
      .set(headers(browser))
      .send({ email, password: candidate });
  try {
    await connection`WITH account AS (INSERT INTO users (email) VALUES (${googleOnlyEmail}) RETURNING id)
      INSERT INTO google_identities (user_id, issuer, subject)
      SELECT id, 'https://accounts.google.com', ${randomUUID()} FROM account`;
    const missingPassword = await api
      .post('/api/v1/auth/signin')
      .set(headers(await anonymous()))
      .send({ email: googleOnlyEmail, password });
    const unknownAccount = await signin(await anonymous());
    assert.equal(missingPassword.status, 401);
    assert.equal(unknownAccount.status, 401);
    assert.equal(
      readTestResponseField(missingPassword.body, 'error', 'code'),
      readTestResponseField(unknownAccount.body, 'error', 'code'),
    );
    assert.equal(
      readTestResponseField(missingPassword.body, 'error', 'message'),
      readTestResponseField(unknownAccount.body, 'error', 'message'),
    );
    assert.equal(missingPassword.headers['set-cookie'], undefined);

    assert.equal((await api.post('/api/v1/auth/csrf')).status, 403);
    assert.equal(
      (await api.post('/api/v1/auth/csrf').set('Origin', 'null')).status,
      403,
    );
    const expiredContext = await anonymous();
    const contextDigest = createHash('sha256')
      .update(requireTestValue(expiredContext.cookie.split('=')[1]))
      .digest('hex');
    await connection`UPDATE pre_auth_contexts SET expires_at = now() WHERE secret_digest = ${contextDigest}`;
    assert.equal((await signin(expiredContext)).status, 403);

    const preAuth = await anonymous();
    assert.deepEqual(
      (await api.get('/api/v1/auth/google/status').expect(200)).body,
      { enabled: false },
    );
    await api
      .post('/api/v1/auth/google/start')
      .set(headers(preAuth))
      .send({ purpose: 'sign_in' })
      .expect(503);
    await api
      .get('/api/v1/auth/google/callback')
      .expect(303)
      .expect('Location', '/signin?google=unavailable');
    const signup = (candidate = password) =>
      api
        .post('/api/v1/auth/signup')
        .set(headers(preAuth))
        .send({
          email: ` ${email.toUpperCase()} `,
          password: candidate,
          fullName: 'Neuton Tester',
        });
    assert.equal((await signup('testpass9')).status, 400);
    assert.equal((await signup(`${'😀'.repeat(64)}a`)).status, 400);
    const preAuthDigest = createHash('sha256')
      .update(requireTestValue(preAuth.cookie.split('=')[1]))
      .digest('hex');
    const { pending } = await connection.begin(async (gate) => {
      const [owner] = await gate<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid FROM pre_auth_contexts
        WHERE secret_digest = ${preAuthDigest} FOR UPDATE`;
      assert.ok(owner);
      const pending = Promise.all([signup(), signup()]);
      await waitForBlockedTransactions(connection, owner.pid, 2);
      return { pending };
    });
    const attempts = await pending;
    assert.deepEqual(
      attempts.map((result) => result.status).sort(),
      [201, 409],
    );
    const created = requireTestValue(
      attempts.find((result) => result.status === 201),
    );
    const accountId = z
      .string()
      .parse(readTestResponseField(created.body, 'user', 'id'));
    assert.deepEqual(created.body, {
      user: {
        id: accountId,
        email,
        fullName: 'Neuton Tester',
        avatarUrl: null,
      },
    });
    const current = await authenticated(created);
    assert.deepEqual(
      readTestResponseField(
        (await read(current).expect(200)).body,
        'memberships',
      ),
      [],
    );
    const [stored] = await connection<
      { password_hash: string }[]
    >`SELECT password_hash FROM users WHERE id = ${accountId}`;
    assert.ok(stored);
    assert.match(stored.password_hash, /^\$argon2id\$v=19\$m=19456,t=3,p=1\$/);
    assert.equal(
      (await api.get('/api/v1/profile').set('Cookie', current.cookie)).status,
      200,
    );
    assert.equal(
      (
        await api
          .patch('/api/v1/profile')
          .set('Cookie', current.cookie)
          .send({ fullName: 'No' })
      ).status,
      403,
    );
    const edited = await api
      .patch('/api/v1/profile')
      .set(headers(current))
      .send({
        fullName: 'Updated Name',
        avatarUrl: 'https://example.com/avatar.png',
        passwordHash: 'untrusted',
      });
    assert.equal(edited.status, 200);
    const profile = readTestResponseField(edited.body, 'profile');
    assert.ok(typeof profile === 'object' && profile !== null);
    assert.equal('passwordHash' in profile, false);

    const shop = await api
      .post('/api/v1/shops')
      .set(headers(current))
      .send({ name: email, countryCode: 'IL' });
    assert.equal(shop.status, 201);
    shopId = z.string().parse(readTestResponseField(shop.body, 'shop', 'id'));
    const missingShop = await api
      .get('/api/v1/shop')
      .set('Cookie', current.cookie)
      .expect(400);
    assert.equal(
      readTestResponseField(missingShop.body, 'error', 'code'),
      'MISSING_SHOP_ID',
    );
    assert.equal(
      (
        await api
          .get('/api/v1/shop')
          .set({ Cookie: current.cookie, 'x-shop-id': shopId })
      ).status,
      200,
    );
    assert.equal(
      (
        await api
          .get('/api/v1/shop')
          .set({ Cookie: current.cookie, 'x-shop-id': randomUUID() })
      ).status,
      403,
    );
    const inspection = await read(current);
    assert.equal(inspection.status, 200);
    assert.equal(inspection.headers['cache-control'], 'no-store');
    assert.equal(
      readTestResponseField(inspection.body, 'user', 'fullName'),
      'Updated Name',
    );
    const [ownerMembership] = z
      .array(membershipShape)
      .parse(readTestResponseField(inspection.body, 'memberships'));
    assert.equal(
      readTestResponseField(inspection.body, 'memberships', 'length'),
      1,
    );
    assert.ok(ownerMembership);
    assert.equal(ownerMembership.role, 'owner');
    assert.deepEqual(
      ownerMembership.shop,
      readTestResponseField(shop.body, 'shop'),
    );
    assert.equal(ownerMembership.permissions.length, 34);
    assert.ok(ownerMembership.permissions.includes('orders.view_profit'));
    const currentSession = readTestResponseField(inspection.body, 'session');
    assert.ok(typeof currentSession === 'object' && currentSession !== null);
    const currentId = z
      .string()
      .parse(readTestResponseField(currentSession, 'id'));
    assert.deepEqual(Object.keys(currentSession).sort(), [
      'absoluteExpiresAt',
      'id',
      'idleExpiresAt',
      'lastActivityAt',
      'nextRenewalAt',
    ]);

    const jwt = await new SignJWT({ email })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('neuton')
      .setAudience('neuton-api')
      .setSubject(accountId)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new Uint8Array(32));
    assert.equal(
      (await api.get('/api/v1/session').set('Authorization', `Bearer ${jwt}`))
        .status,
      401,
    );
    assert.equal(
      (
        await read({
          cookie: `__Host-neuton-session=${currentId}`,
          proof: '',
        })
      ).status,
      401,
    );

    const [before] =
      await connection`SELECT password_hash, security_version, xmin::text AS row_version
      FROM users WHERE id = ${accountId}`;
    assert.equal(before?.password_hash, stored.password_hash);
    assert.equal(
      (await signin(await anonymous(), 'wrong password')).status,
      401,
    );
    const login = await signin(await anonymous());
    assert.equal(login.status, 200);
    assert.equal(readTestResponseField(login.body, 'user', 'id'), accountId);
    const second = await authenticated(login);
    const [after] =
      await connection`SELECT password_hash, security_version, xmin::text AS row_version
      FROM users WHERE id = ${accountId}`;
    assert.deepEqual(after, before);
    const secondId = z
      .string()
      .parse(readTestResponseField((await read(second)).body, 'session', 'id'));
    assert.equal(
      (
        await api.get('/api/v1/session').set({
          Cookie: second.cookie,
          'X-Session-Id': currentId,
        })
      ).status,
      401,
    );
    const unicodePassword = '😀'.repeat(64);
    const foreign = await authenticated(
      await api
        .post('/api/v1/auth/signup')
        .set(headers(await anonymous()))
        .send({ email: otherEmail, password: unicodePassword }),
    );
    const foreignShop = await api
      .post('/api/v1/shops')
      .set(headers(foreign))
      .send({ name: otherEmail, countryCode: 'ES' })
      .expect(201);
    foreignShopId = z
      .string()
      .parse(readTestResponseField(foreignShop.body, 'shop', 'id'));
    await connection`INSERT INTO shop_members (shop_id, user_id, role) VALUES (${foreignShopId}, ${accountId}, 'member')`;
    const multiShop = await read(current)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    const memberships = z
      .array(membershipShape)
      .parse(readTestResponseField(multiShop.body, 'memberships'));
    assert.equal(memberships.length, 2);
    assert.deepEqual(
      memberships.find(({ shop }) => shop.id === shopId),
      ownerMembership,
    );
    const memberMembership = memberships.find(
      ({ shop }) => shop.id === foreignShopId,
    );
    assert.ok(memberMembership);
    assert.equal(memberMembership.role, 'member');
    assert.equal(memberMembership.permissions.length, 10);
    assert.ok(memberMembership.permissions.includes('payments.record'));
    assert.ok(!memberMembership.permissions.includes('payments.record_refund'));
    assert.ok(!memberMembership.permissions.includes('orders.view_profit'));
    const list = await api
      .get('/api/v1/auth/sessions')
      .set('Cookie', current.cookie);
    assert.equal(readTestResponseField(list.body, 'sessions', 'length'), 2);
    assert.equal(
      z
        .array(z.object({ current: z.boolean() }))
        .parse(readTestResponseField(list.body, 'sessions'))
        .filter((session) => session.current).length,
      1,
    );
    const revoke = (browser: Browser, id: string) =>
      api.delete(`/api/v1/auth/sessions/${id}`).set(headers(browser));
    assert.equal((await revoke(foreign, secondId)).status, 404);
    assert.equal((await revoke(foreign, randomUUID())).status, 404);
    assert.equal(
      (
        await api
          .post('/api/v1/auth/logout')
          .set({ ...headers(second), Origin: 'https://foreign.example.test' })
      ).status,
      403,
    );
    assert.equal((await read(second)).status, 200);
    assert.equal(securityEvents().length, 0);
    assert.equal((await revoke(current, secondId)).status, 204);
    assert.equal((await revoke(current, secondId)).status, 204);
    assert.equal((await read(second)).status, 401);
    assert.equal(securityEvents().length, 1);

    const renew = () =>
      api.post('/api/v1/auth/session/renew').set(headers(current));
    assert.deepEqual(
      (await renew()).body,
      readTestResponseField(inspection.body, 'session'),
    );
    await connection`UPDATE user_sessions SET last_activity_at = now() - interval '6 minutes' WHERE id = ${currentId}`;
    const renewals = await Promise.all([renew(), renew()]);
    assert.deepEqual(
      renewals.map((response) => response.status),
      [200, 200],
    );
    assert.deepEqual(
      requireTestValue(renewals[0]).body,
      requireTestValue(renewals[1]).body,
    );
    assert.equal(
      readTestResponseField(
        requireTestValue(renewals[0]).body,
        'absoluteExpiresAt',
      ),
      readTestResponseField(inspection.body, 'session', 'absoluteExpiresAt'),
    );

    const newPassword = '😀'.repeat(64);
    const peer = await authenticated(await signin(await anonymous()));
    const signOutOnly = await authenticated(await signin(await anonymous()));
    const [afterRepeat] = await connection<
      { password_hash: string }[]
    >`SELECT password_hash FROM users WHERE id = ${accountId}`;
    assert.equal(afterRepeat?.password_hash, stored.password_hash);
    assert.equal(
      (await api.post('/api/v1/auth/logout').set(headers(signOutOnly))).status,
      204,
    );
    assert.equal((await read(signOutOnly)).status, 401);
    assert.equal((await read(current)).status, 200);
    const changePassword = (currentPassword: string, candidate = newPassword) =>
      api
        .post('/api/v1/profile/password')
        .set({
          ...headers(current),
          'x-trace-id': 'd4a56d3002264485a58cf67368cdcaa7',
        })
        .send({ currentPassword, newPassword: candidate });
    assert.equal((await changePassword(password, 'testpass9')).status, 400);
    assert.equal(
      (await changePassword(password, `${newPassword}a`)).status,
      400,
    );
    const rejected = await changePassword('incorrect-password');
    assert.equal(rejected.status, 400);
    assert.equal(
      readTestResponseField(rejected.body, 'error', 'message'),
      'Current password is incorrect',
    );
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal(securityEvents().length, 2);
    const changed = await changePassword(password);
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body, { ok: true });
    const replacement = await authenticated(changed);
    assert.equal((await read(current)).status, 401);
    assert.equal((await read(peer)).status, 401);
    assert.equal((await read(replacement)).status, 200);
    assert.equal(
      (
        await api
          .post('/api/v1/auth/logout')
          .set(headers({ ...replacement, proof: current.proof }))
      ).status,
      403,
    );
    assert.equal((await signin(await anonymous(), password)).status, 401);
    const latest = await authenticated(
      await signin(await anonymous(), newPassword),
    );
    assert.equal(
      (await api.post('/api/v1/auth/logout-all').set(headers(latest))).status,
      204,
    );
    assert.equal((await read(latest)).status, 401);
    assert.equal((await read(replacement)).status, 401);
    const events = securityEvents();
    assert.deepEqual(
      events.map(({ event }) => event),
      [
        'session_revoked',
        'session_revoked',
        'session_replaced',
        'sessions_revoked',
      ],
    );
    const expectedReasons = ['targeted', 'current', undefined, undefined];
    for (const [
      index,
      {
        event,
        time,
        userId,
        traceId,
        requestId,
        sessionId,
        reason,
        level,
        msg,
        ...extra
      },
    ] of events.entries()) {
      assert.ok(typeof time === 'number');
      assert.equal(userId, accountId);
      assert.match(String(traceId), /^[\da-f-]+$/i);
      assert.match(String(requestId), /^[\da-f-]+$/i);
      assert.equal(typeof sessionId, 'string');
      assert.equal(level, 30);
      assert.equal(typeof msg, 'string');
      assert.equal(reason, expectedReasons[index]);
      assert.deepEqual(extra, { entryPoint: 'http' });
      if (event === 'session_replaced')
        assert.equal(traceId, changed.headers['x-trace-id']);
    }
    const captured = JSON.stringify(events);
    for (const secret of [
      password,
      newPassword,
      requireTestValue(current.cookie.split('=')[1]),
      current.proof,
      requireTestValue(replacement.cookie.split('=')[1]),
      replacement.proof,
    ]) {
      assert.ok(
        !captured.includes(secret),
        'Security event exposed credentials',
      );
    }
    failDelivery = true;
    assert.equal(
      (await api.post('/api/v1/auth/logout').set(headers(foreign))).status,
      204,
    );
    failDelivery = false;
    assert.ok(failedWrites > 0);
    assert.equal((await read(foreign)).status, 401);
    const unicodeLogin = await api
      .post('/api/v1/auth/signin')
      .set(headers(await anonymous()))
      .send({ email: otherEmail, password: unicodePassword });
    const unicodeBrowser = await authenticated(unicodeLogin);
    await api
      .post('/api/v1/profile/password')
      .set(headers(unicodeBrowser))
      .send({ currentPassword: unicodePassword, newPassword: password })
      .expect(200);
  } finally {
    if (shopId) await connection`DELETE FROM shops WHERE id = ${shopId}`;
    if (foreignShopId)
      await connection`DELETE FROM shops WHERE id = ${foreignShopId}`;
    await connection`DELETE FROM users WHERE email IN (${email}, ${otherEmail}, ${googleOnlyEmail})`;
    await app.close();
    await connection.end();
    await sql.end();
  }
});
