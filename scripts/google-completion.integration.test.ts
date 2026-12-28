import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import postgres from 'postgres';
import request from 'supertest';
import { z } from 'zod';
import {
  GOOGLE_ISSUER,
  GOOGLE_OIDC,
  type GoogleIdentity,
  type GoogleOidc,
} from '../src/modules/identity/google-oidc.js';
import { SIGN_IN_LIMITER } from '../src/modules/identity/signin-limiter.js';
import { readIdentityTestCookies } from './support/identityTestCookies.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const origin = 'https://app.example.test';
const auth = '/api/v1/auth';
Object.assign(process.env, {
  APP_ORIGIN: origin,
  GOOGLE_CLIENT_ID: 'fixture',
  GOOGLE_CLIENT_SECRET: 'fixture-secret',
  GOOGLE_REDIRECT_URI: `${origin}${auth}/google/callback`,
  GOOGLE_OAUTH_FLOW_KEY: Buffer.alloc(32, 5).toString('base64url'),
});

if (testDatabaseUrl)
  after(async () => (await import('../src/db/client.js')).sql.end());

function cookie(response: request.Response, name: string) {
  const cookies = readIdentityTestCookies(response.headers['set-cookie']);
  const found = cookies.find((value) =>
    value.startsWith(`__Host-neuton-${name}=`),
  );
  assert.ok(found);
  return requireTestValue(found.split(';')[0]);
}

test('Google completion signs up and signs in by subject, rejects wrong binding, collisions, replay and a removed link', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { AppModule } = await import('../src/app.js');
  const { testApplication } = await import('./support/httpClient.js');
  const connection = postgres(requireTestValue(testDatabaseUrl));
  const subject = randomUUID();
  const email = `${randomUUID()}@example.test`;
  const passwordEmail = `${randomUUID()}@example.test`;
  const disputedEmail = `${randomUUID()}@example.test`;
  const raceEmail = `${randomUUID()}@example.test`;
  const raceOtherEmail = `${randomUUID()}@example.test`;
  const sharedEmail = `${randomUUID()}@example.test`;
  const sameBrowserEmail = `${randomUUID()}@example.test`;
  const otherPasswordEmail = `${randomUUID()}@example.test`;
  let identity: GoogleIdentity = {
    issuer: GOOGLE_ISSUER,
    subject,
    email: ` ${email.toUpperCase()} `,
    emailVerified: true,
    name: ' Google Fixture ',
  };
  const provider: GoogleOidc = {
    authorizationUrl: ({ state }) =>
      `${GOOGLE_ISSUER}/o/oauth2/v2/auth?state=${state}`,
    exchange: () => Promise.resolve(identity),
  };
  const app = await testApplication(
    AppModule,
    [
      [GOOGLE_OIDC, provider],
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
    { origins: [origin] },
  );
  t.after(async () => {
    await connection`DELETE FROM users WHERE email IN (${email}, ${passwordEmail}, ${disputedEmail}, ${raceEmail},
      ${raceOtherEmail}, ${sharedEmail}, ${sameBrowserEmail}, ${otherPasswordEmail})`;
    await app.close();
    await connection.end();
  });
  const api = request(app.getHttpServer());
  async function pending() {
    const csrf = await api
      .post(`${auth}/csrf`)
      .set('Origin', origin)
      .expect(200);
    const headers = {
      Origin: origin,
      Cookie: cookie(csrf, 'context'),
      'X-CSRF-Token': z
        .string()
        .parse(readTestResponseField(csrf.body, 'token')),
    };
    const started = await api
      .post(`${auth}/google/start`)
      .set(headers)
      .send({ purpose: 'sign_in' })
      .expect(200);
    const state = new URL(
      z.string().parse(readTestResponseField(started.body, 'authorizationUrl')),
    ).searchParams.get('state');
    assert.ok(state);
    const callback = await api
      .get(`${auth}/google/callback`)
      .set('Cookie', headers.Cookie)
      .query({ state, code: 'fixture' })
      .expect(303);
    const id = new URLSearchParams(
      callback.headers.location?.split('#')[1],
    ).get('completionId');
    assert.ok(id);
    return { headers, id };
  }
  const complete = (
    attempt: Awaited<ReturnType<typeof pending>>,
    headers = attempt.headers,
  ) =>
    api
      .post(`${auth}/google/complete`)
      .set(headers)
      .send({ completionId: attempt.id });
  const read = (value: string) =>
    api.get('/api/v1/session').set('Cookie', value).expect(200);

  const signup = await pending();
  const foreign = await pending();
  await complete(signup, { ...foreign.headers }).expect(400);
  await complete(signup, { ...signup.headers, 'X-CSRF-Token': 'wrong' }).expect(
    403,
  );
  const created = await complete(signup)
    .expect(200)
    .expect('Cache-Control', 'no-store');
  assert.deepEqual(created.body, {
    outcome: 'signed_up',
    destination: '/dashboard',
  });
  const cookies = readIdentityTestCookies(created.headers['set-cookie']);
  assert.ok(
    cookies.some((value) =>
      /^__Host-neuton-session=.*; Path=\/;.*; HttpOnly; Secure; SameSite=Lax$/.test(
        value,
      ),
    ),
  );
  assert.ok(
    cookies.some(
      (value) =>
        value.startsWith('__Host-neuton-context=;') &&
        value.includes('Expires=Thu, 01 Jan 1970'),
    ),
  );
  const current = await read(cookie(created, 'session'));
  const id = z
    .string()
    .parse(readTestResponseField(current.body, 'user', 'id'));
  assert.deepEqual(readTestResponseField(current.body, 'user'), {
    id,
    email,
    fullName: 'Google Fixture',
    avatarUrl: null,
  });
  const [stored] =
    await connection`SELECT u.password_hash, g.subject, s.sign_in_method FROM users u
    JOIN google_identities g ON g.user_id = u.id JOIN user_sessions s ON s.user_id = u.id WHERE u.id = ${id}`;
  assert.deepEqual(stored, {
    password_hash: null,
    subject,
    sign_in_method: 'google',
  });
  await complete(signup).expect(400);

  identity = { issuer: GOOGLE_ISSUER, subject, emailVerified: false };
  const returned = await complete(await pending()).expect(200);
  assert.equal(readTestResponseField(returned.body, 'outcome'), 'signed_in');
  assert.deepEqual(
    readTestResponseField(
      (await read(cookie(returned, 'session'))).body,
      'user',
    ),
    readTestResponseField(current.body, 'user'),
  );
  const stale = await pending();
  await connection.begin(async (tx) => {
    await tx`UPDATE users SET google_link_revision = google_link_revision + 1 WHERE id = ${id}`;
    await tx`DELETE FROM google_identities WHERE user_id = ${id}`;
  });
  await complete(stale).expect(400);
  assert.equal(
    (
      await connection`SELECT user_id FROM google_identities WHERE user_id = ${id}`
    ).length,
    0,
  );

  identity = { ...identity, subject: randomUUID(), email: disputedEmail };
  const unverified = await complete(await pending()).expect(400);
  assert.equal(
    readTestResponseField(unverified.body, 'error', 'code'),
    'GOOGLE_EMAIL_REQUIRED',
  );
  identity = { ...identity, email: passwordEmail, emailVerified: true };
  const switched = await pending();
  const password = await api
    .post(`${auth}/signup`)
    .set(switched.headers)
    .send({ email: passwordEmail, password: 'fixture-password' })
    .expect(201);
  const passwordCookie = cookie(password, 'session');
  const active = await complete(switched, {
    ...switched.headers,
    Cookie: `${switched.headers.Cookie}; ${passwordCookie}`,
  }).expect(409);
  assert.equal(
    readTestResponseField(active.body, 'error', 'code'),
    'GOOGLE_SESSION_CHANGED',
  );
  const passwordCsrf = await api
    .post(`${auth}/csrf`)
    .set('Origin', origin)
    .set('Cookie', passwordCookie)
    .expect(200);
  const newProof = await complete(switched, {
    Origin: origin,
    Cookie: passwordCookie,
    'X-CSRF-Token': z
      .string()
      .parse(readTestResponseField(passwordCsrf.body, 'token')),
  }).expect(409);
  assert.equal(
    readTestResponseField(newProof.body, 'error', 'code'),
    'GOOGLE_SESSION_CHANGED',
  );
  await complete(switched).expect(400);
  const collision = await complete(await pending()).expect(409);
  assert.equal(
    readTestResponseField(collision.body, 'error', 'code'),
    'GOOGLE_EMAIL_IN_USE',
  );
  assert.equal(
    (
      await connection`SELECT user_id FROM google_identities WHERE subject = ${identity.subject}`
    ).length,
    0,
  );

  identity = { ...identity, subject: randomUUID(), email: raceEmail };
  const first = await pending();
  identity = { ...identity, email: raceOtherEmail };
  const second = await pending();
  const race = await Promise.all([complete(first), complete(second)]);
  assert.deepEqual(race.map(({ status }) => status).sort(), [200, 400]);
  assert.equal(
    (
      await connection`SELECT id FROM users WHERE email IN (${raceEmail}, ${raceOtherEmail})`
    ).length,
    1,
  );

  identity = { ...identity, subject: randomUUID(), email: sharedEmail };
  const sameEmail = await pending();
  const passwordBrowser = await pending();
  const passwordSignup = (
    attempt: Awaited<ReturnType<typeof pending>>,
    address: string,
  ) =>
    api
      .post(`${auth}/signup`)
      .set(attempt.headers)
      .send({ email: address, password: 'fixture-password' });
  const emailRace = await Promise.all([
    complete(sameEmail),
    passwordSignup(passwordBrowser, sharedEmail.toUpperCase()),
  ]);
  assert.ok(emailRace[0].status === 200 || emailRace[1].status === 201);
  assert.ok(emailRace.some(({ status }) => status === 409));
  assert.equal(
    (await connection`SELECT id FROM users WHERE email = ${sharedEmail}`)
      .length,
    1,
  );

  identity = { ...identity, subject: randomUUID(), email: sameBrowserEmail };
  const sameBrowser = await pending();
  const browserRace = await Promise.all([
    complete(sameBrowser),
    passwordSignup(sameBrowser, otherPasswordEmail),
  ]);
  assert.equal(browserRace.filter(({ status }) => status < 300).length, 1);
  assert.equal(
    (
      await connection`SELECT id FROM users WHERE email IN (${sameBrowserEmail}, ${otherPasswordEmail})`
    ).length,
    1,
  );
});

test('Google linking consumes proof in the initiating session and never replaces another link', {
  skip: skipWithoutDisposableDatabase,
}, async (t) => {
  const { AppModule } = await import('../src/app.js');
  const { testApplication } = await import('./support/httpClient.js');
  const firstEmail = `${randomUUID()}@example.test`;
  const secondEmail = `${randomUUID()}@example.test`;
  const thirdEmail = `${randomUUID()}@example.test`;
  const password = 'fixture-password';
  const firstSubject = randomUUID();
  let identity: GoogleIdentity = {
    issuer: GOOGLE_ISSUER,
    subject: firstSubject,
    email: 'different@example.test',
    emailVerified: false,
  };
  const provider: GoogleOidc = {
    authorizationUrl: ({ state }) =>
      `${GOOGLE_ISSUER}/o/oauth2/v2/auth?state=${state}`,
    exchange: () => Promise.resolve(identity),
  };
  const app = await testApplication(
    AppModule,
    [
      [GOOGLE_OIDC, provider],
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
    { origins: [origin] },
  );
  const connection = postgres(requireTestValue(testDatabaseUrl));
  t.after(async () => {
    await connection`DELETE FROM users WHERE email IN (${firstEmail}, ${secondEmail}, ${thirdEmail})`;
    await app.close();
    await connection.end();
  });
  const api = request(app.getHttpServer());
  async function headers(session?: string) {
    const csrf = api.post(`${auth}/csrf`).set('Origin', origin);
    if (session) csrf.set('Cookie', session);
    const proof = await csrf.expect(200);
    return {
      Origin: origin,
      Cookie: session ?? cookie(proof, 'context'),
      'X-CSRF-Token': z
        .string()
        .parse(readTestResponseField(proof.body, 'token')),
    };
  }
  async function signup(email: string) {
    const binding = await headers();
    const signedUp = await api
      .post(`${auth}/signup`)
      .set(binding)
      .send({ email, password })
      .expect(201);
    return headers(cookie(signedUp, 'session'));
  }
  const first = await signup(firstEmail);
  const second = await signup(secondEmail);
  const read = (binding: typeof first) =>
    api.get('/api/v1/session').set('Cookie', binding.Cookie).expect(200);
  const before = await read(first);
  assert.equal(readTestResponseField(before.body, 'hasPassword'), true);
  assert.equal(readTestResponseField(before.body, 'googleLinked'), false);
  const loginBinding = await headers();
  const sameAccount = await api
    .post(`${auth}/signin`)
    .set(loginBinding)
    .send({ email: firstEmail, password })
    .expect(200);
  const otherSession = await headers(cookie(sameAccount, 'session'));
  async function pending(binding: typeof first) {
    const started = await api
      .post(`${auth}/google/start`)
      .set(binding)
      .send({ purpose: 'link' })
      .expect(200);
    const state = new URL(
      z.string().parse(readTestResponseField(started.body, 'authorizationUrl')),
    ).searchParams.get('state');
    assert.ok(state);
    const callback = await api
      .get(`${auth}/google/callback`)
      .set('Cookie', binding.Cookie)
      .query({ state, code: 'fixture' })
      .expect(303);
    const fragment = new URLSearchParams(
      callback.headers.location?.split('#')[1],
    );
    assert.equal(fragment.get('purpose'), 'link');
    const id = fragment.get('completionId');
    assert.ok(id);
    return id;
  }
  const complete = (id: string, binding = first) =>
    api
      .post(`${auth}/google/complete`)
      .set(binding)
      .send({ completionId: id, purpose: 'link' });

  const completion = await pending(first);
  const competingSubject = randomUUID();
  identity = { ...identity, subject: competingSubject };
  const competing = await pending(first);
  await complete(completion, otherSession).expect(400);
  await complete(completion, { ...first, 'X-CSRF-Token': 'wrong' }).expect(403);
  const race = await Promise.all([complete(completion), complete(competing)]);
  assert.deepEqual(race.map(({ status }) => status).sort(), [200, 400]);
  const linked = requireTestValue(race.find(({ status }) => status === 200));
  const winningSubject =
    race[0].status === 200 ? firstSubject : competingSubject;
  const losingSubject =
    race[0].status === 200 ? competingSubject : firstSubject;
  assert.deepEqual(linked.body, {
    outcome: 'linked',
    destination: '/settings/security',
  });
  assert.equal(linked.headers['set-cookie'], undefined);
  const after = await read(first);
  assert.equal(readTestResponseField(after.body, 'hasPassword'), true);
  assert.equal(readTestResponseField(after.body, 'googleLinked'), true);
  assert.equal(
    readTestResponseField(after.body, 'session', 'id'),
    readTestResponseField(before.body, 'session', 'id'),
  );
  await complete(completion).expect(400);
  await complete(competing).expect(400);
  identity = { ...identity, subject: losingSubject };
  await complete(await pending(first)).expect(409);

  identity = { ...identity, subject: winningSubject };
  await complete(await pending(first)).expect(200);
  const claimedElsewhere = await pending(second);
  await complete(claimedElsewhere, second).expect(409);
  await complete(claimedElsewhere, second).expect(400);
  const revoked = await pending(otherSession);
  await api.post(`${auth}/logout`).set(otherSession).expect(204);
  await complete(revoked, otherSession).expect(401);
  const links =
    await connection`SELECT u.email, g.subject, u.google_link_revision FROM google_identities g
    JOIN users u ON u.id = g.user_id WHERE u.email IN (${firstEmail}, ${secondEmail})`;
  assert.deepEqual(
    [...links],
    [{ email: firstEmail, subject: winningSubject, google_link_revision: 1 }],
  );

  identity = { ...identity, subject: randomUUID() };
  const third = await signup(thirdEmail);
  const secondProof = await pending(second);
  const thirdProof = await pending(third);
  const sameSubjectRace = await Promise.all([
    complete(secondProof, second),
    complete(thirdProof, third),
  ]);
  assert.deepEqual(
    sameSubjectRace.map(({ status }) => status).sort(),
    [200, 409],
  );
  const expiryProof = await pending(second);
  const secondSession = await api
    .get('/api/v1/session')
    .set('Cookie', second.Cookie)
    .expect(200);
  const secondSessionId = z
    .string()
    .parse(readTestResponseField(secondSession.body, 'session', 'id'));
  await connection`UPDATE user_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = ${secondSessionId}`;
  await complete(expiryProof, second).expect(401);
});
