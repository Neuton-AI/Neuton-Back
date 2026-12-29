import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../src/db/schema/index.js';
import { AppError } from '../src/lib/errors.js';
import { SessionService } from '../src/modules/identity/session.service.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

const url = testDatabaseUrl;
const skip = skipWithoutDisposableDatabase;
const day = 86_400_000;

test('opaque sessions use the account version and both strict expiry boundaries', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(url));
  let now = new Date('2026-01-01T00:00:00Z');
  const sessions = new SessionService(
    drizzle(connection, { schema }),
    () => now,
  );
  const id = randomUUID();
  const email = `${id}@example.test`;
  const account = {
    id,
    passwordHash: 'credential-snapshot',
    securityVersion: 0,
  };
  try {
    await connection`INSERT INTO users (id, email, password_hash) VALUES (${id}, ${email}, ${account.passwordHash})`;
    const issued = await sessions.issue(account, now);
    assert.ok(issued);
    assert.equal(Buffer.from(issued.secret, 'base64url').length, 32);
    assert.equal(await sessions.resolve(issued.session.id), null);
    assert.equal(
      issued.session.idleExpiresAt.getTime(),
      now.getTime() + 7 * day,
    );
    assert.equal(
      issued.session.absoluteExpiresAt.getTime(),
      now.getTime() + 30 * day,
    );
    const [stored] = await connection<
      { secret_digest: string; sign_in_method: string }[]
    >`SELECT secret_digest, sign_in_method FROM user_sessions WHERE id = ${issued.session.id}`;
    assert.ok(stored);
    assert.equal(
      stored.secret_digest,
      createHash('sha256').update(issued.secret).digest('hex'),
    );
    assert.equal(stored.sign_in_method, 'password');
    assert.equal('secretDigest' in issued.session, false);
    assert.equal((await sessions.resolve(issued.secret))?.email, email);

    now = issued.session.idleExpiresAt;
    assert.equal(await sessions.resolve(issued.secret), null);
    await connection`UPDATE user_sessions SET idle_expires_at = absolute_expires_at WHERE id = ${issued.session.id}`;
    now = new Date(issued.session.absoluteExpiresAt.getTime() - 1);
    assert.equal((await sessions.resolve(issued.secret))?.userId, id);
    now = issued.session.absoluteExpiresAt;
    assert.equal(await sessions.resolve(issued.secret), null);

    now = issued.session.createdAt;
    await connection`UPDATE user_sessions SET revoked_at = ${now.toISOString()} WHERE id = ${issued.session.id}`;
    assert.equal(await sessions.resolve(issued.secret), null);
    const other = await sessions.issue(account, now);
    assert.ok(other);
    now = new Date(other.session.lastActivityAt.getTime() + 299_999);
    assert.equal((await sessions.renew(other.session)).extended, false);
    now = new Date(now.getTime() + 1);
    assert.equal((await sessions.renew(other.session)).extended, true);
    const absolute = other.session.absoluteExpiresAt.toISOString();
    await connection`UPDATE user_sessions SET idle_expires_at = ${absolute} WHERE id = ${other.session.id}`;
    now = new Date(other.session.absoluteExpiresAt.getTime() - day);
    const capped = await sessions.renew(other.session);
    assert.equal(capped.session.idleExpiresAt.toISOString(), absolute);
    await connection`UPDATE users SET security_version = 1 WHERE id = ${id}`;
    assert.equal(await sessions.resolve(other.secret), null);
    assert.equal(await sessions.issue(account, now), null);
    assert.equal(
      await sessions.issue(
        { ...account, passwordHash: 'stale-hash', securityVersion: 1 },
        now,
      ),
      null,
    );
  } finally {
    await connection`DELETE FROM users WHERE id = ${id}`;
    await connection.end();
  }
});

test('renewing a Google session preserves its sign-in method', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(url));
  let now = new Date('2026-01-01T00:00:00Z');
  const sessions = new SessionService(
    drizzle(connection, { schema }),
    () => now,
  );
  const account = { id: randomUUID(), securityVersion: 0 };
  try {
    await connection`INSERT INTO users (id, email) VALUES (${account.id}, ${`${account.id}@example.test`})`;
    const issued = await sessions.transaction((tx) =>
      sessions.insert(tx, account, now, 'google'),
    );
    now = new Date(now.getTime() + 300_000);
    const renewed = await sessions.renew(issued.session);
    assert.equal(renewed.extended, true);
    assert.equal(renewed.session.signInMethod, 'google');
    assert.equal(
      (await sessions.resolve(issued.secret))?.signInMethod,
      'google',
    );
  } finally {
    await connection`DELETE FROM users WHERE id = ${account.id}`;
    await connection.end();
  }
});

test('Google links enforce a canonical issuer and one-to-one account ownership', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(url));
  const owner = randomUUID();
  const other = randomUUID();
  const subject = randomUUID();
  const link = (id: string, issuer: string, sub: string) => connection`
    INSERT INTO google_identities (user_id, issuer, subject) VALUES (${id}, ${issuer}, ${sub})`;
  const issuer = 'https://accounts.google.com';
  try {
    await connection`INSERT INTO users (id, email) VALUES
      (${owner}, ${`${owner}@example.test`}), (${other}, ${`${other}@example.test`})`;
    await link(owner, issuer, subject);
    await assert.rejects(link(owner, issuer, randomUUID()), {
      code: '23505',
      constraint_name: 'google_identities_pkey',
    });
    await assert.rejects(link(other, issuer, subject), {
      code: '23505',
      constraint_name: 'google_identities_issuer_subject_unique',
    });
    await assert.rejects(link(other, `${issuer}/`, subject), {
      code: '23514',
      constraint_name: 'google_identities_canonical_issuer',
    });
  } finally {
    await connection`DELETE FROM users WHERE id IN (${owner}, ${other})`;
    await connection.end();
  }
});

test('cleanup removes expired contexts, old sessions, and expired Google attempts in repeatable batches', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(url));
  const now = new Date('2026-01-01T00:00:00Z');
  const timestamp = now.toISOString();
  const sessions = new SessionService(
    drizzle(connection, { schema }),
    () => now,
  );
  const userId = randomUUID();
  const prefix = userId.replaceAll('-', '');
  try {
    await connection`INSERT INTO users (id, email, password_hash) VALUES (${userId}, ${`${userId}@example.test`}, 'test')`;
    await connection`
      INSERT INTO pre_auth_contexts (secret_digest, expires_at)
      SELECT ${prefix} || lpad(n::text, 32, '0'),
        CASE WHEN n <= 101 THEN ${timestamp}::timestamptz ELSE ${timestamp}::timestamptz + interval '1 second' END
      FROM generate_series(1, 102) AS n`;
    await connection`
      INSERT INTO user_sessions (user_id, secret_digest, security_version, created_at,
        last_activity_at, idle_expires_at, absolute_expires_at, revoked_at)
      SELECT ${userId}, ${prefix} || lpad(n::text, 32, '0'), 0,
        ${timestamp}::timestamptz - interval '40 days', ${timestamp}::timestamptz - interval '35 days',
        ${timestamp}::timestamptz - interval '1 day', ${timestamp}::timestamptz - interval '1 day',
        CASE WHEN n <= 101 THEN ${timestamp}::timestamptz - interval '30 days' END
      FROM generate_series(1, 102) AS n`;
    const activeContext = `${prefix}${'102'.padStart(32, '0')}`;
    await connection`INSERT INTO google_attempts (state_digest, context_digest, expires_at) VALUES
      (${`${prefix}${'1'.padStart(32, '0')}`}, ${activeContext}, ${timestamp}),
      (${`${prefix}${'2'.padStart(32, '0')}`}, ${activeContext}, ${timestamp}::timestamptz + interval '1 second')`;
    assert.deepEqual(await sessions.cleanup(), {
      sessions: 100,
      preAuthContexts: 100,
      googleAttempts: 1,
    });
    assert.deepEqual(await sessions.cleanup(), {
      sessions: 1,
      preAuthContexts: 1,
      googleAttempts: 0,
    });
    assert.deepEqual(await sessions.cleanup(), {
      sessions: 0,
      preAuthContexts: 0,
      googleAttempts: 0,
    });
    const retained =
      await connection`SELECT id FROM user_sessions WHERE user_id = ${userId}`;
    assert.equal(retained.length, 1);
    const contexts = await connection<{ active: boolean }[]>`
      SELECT expires_at > ${timestamp}::timestamptz AS active
      FROM pre_auth_contexts WHERE secret_digest LIKE ${`${prefix}%`}`;
    assert.deepEqual(
      contexts.map(({ active }) => active),
      [true],
    );
    const attempts = await connection<
      { active: boolean }[]
    >`SELECT expires_at > ${timestamp}::timestamptz AS active
      FROM google_attempts WHERE context_digest = ${activeContext}`;
    assert.deepEqual(
      attempts.map(({ active }) => active),
      [true],
    );
  } finally {
    await connection`DELETE FROM pre_auth_contexts WHERE secret_digest LIKE ${`${prefix}%`}`;
    await connection`DELETE FROM users WHERE id = ${userId}`;
    await connection.end();
  }
});

test('session store failures keep the driver cause internal', async () => {
  const connection = postgres('postgres://unused@127.0.0.1:1/unused');
  await connection.end();
  const sessions = new SessionService(drizzle(connection, { schema }));
  await assert.rejects(sessions.resolve('a'.repeat(43)), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.message, 'Session store unavailable');
    assert.equal(error.details, undefined);
    assert.ok(error.cause instanceof Error);
    assert.equal(
      Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable,
      false,
    );
    return true;
  });
});

test('version changes serialize issuance and renewal and roll back with password replacement', {
  skip,
}, async () => {
  const connection = postgres(requireTestValue(url));
  const competingConnection = postgres(requireTestValue(url));
  const sessions = new SessionService(drizzle(connection, { schema }));
  const competing = new SessionService(
    drizzle(competingConnection, { schema }),
  );
  const id = randomUUID();
  const account = { id, passwordHash: 'old-password-hash', securityVersion: 0 };
  try {
    await connection`INSERT INTO users (id, email, password_hash) VALUES (${id}, ${`${id}@example.test`}, ${account.passwordHash})`;
    const issued = await sessions.issue(account, new Date());
    assert.ok(issued);
    const { session } = issued;
    await assert.rejects(
      sessions.transaction(async (tx) => {
        const { now } = await sessions.lockCurrent(tx, session);
        const version = await sessions.advanceVersion(
          tx,
          session,
          now,
          'password_change',
          'replacement-hash',
        );
        await sessions.insert(
          tx,
          { id, securityVersion: version },
          now,
          'password',
        );
        throw new AppError(503, 'TEST_ABORT', 'Abort transaction');
      }),
      { code: 'TEST_ABORT' },
    );
    const [unchanged] =
      await connection`SELECT password_hash, security_version FROM users WHERE id = ${id}`;
    assert.deepEqual(unchanged, {
      password_hash: account.passwordHash,
      security_version: 0,
    });
    assert.ok(await competing.resolve(issued.secret));

    let overlapping: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await sessions.transaction(async (tx) => {
      const { now } = await sessions.lockCurrent(tx, session);
      overlapping = Promise.allSettled([
        competing.issue(account, now),
        competing.renew(session),
      ]);
      await sessions.advanceVersion(
        tx,
        session,
        now,
        'password_change',
        'new-password-hash',
      );
    });
    const [login, renewal] = requireTestValue(await overlapping);
    assert.deepEqual(login, { status: 'fulfilled', value: null });
    assert.equal(renewal?.status, 'rejected');
    assert.ok(renewal.reason instanceof AppError);
    assert.equal(renewal.reason.statusCode, 401);
    assert.equal(await competing.resolve(issued.secret), null);
    const [changed] =
      await connection`SELECT password_hash FROM users WHERE id = ${id}`;
    assert.equal(changed?.password_hash, 'new-password-hash');
  } finally {
    await connection`DELETE FROM users WHERE id = ${id}`;
    await connection.end();
    await competingConnection.end();
  }
});
