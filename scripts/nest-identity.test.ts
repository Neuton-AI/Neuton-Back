import { asyncTestResult } from './support/asyncTestResult.js';
import { readTestResponseField } from './support/testResponse.js';
import './support/testEnv.js';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Controller, Get, Module, Post, UseGuards } from '@nestjs/common';
import request from 'supertest';
import { createHttpApplication } from '../src/http/application.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { requireActorRole } from '../src/modules/identity/authorization.js';
import type {
  ActorContext,
  ShopContext,
} from '../src/modules/identity/contracts.js';
import { CurrentActor } from '../src/modules/identity/current-actor.js';
import { IdentityModule } from '../src/modules/identity/identity.module.js';
import type { SessionVerificationResult } from '../src/modules/identity/identity.ports.js';
import type { SessionRecord } from '../src/modules/identity/session.service.js';
import {
  csrfProof,
  sessionOrigins,
} from '../src/modules/identity/session-http.js';
import { ShopGuard } from '../src/modules/identity/shop.guard.js';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SHOP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHOP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_SESSION_ID = '44444444-4444-4444-8444-444444444444';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const shop: ShopContext = {
  id: SHOP_A,
  name: 'Kitchen',
  slug: 'kitchen',
  currency: 'ILS',
  timezone: 'Asia/Jerusalem',
  countryCode: 'IL',
  storeAddress: null,
  targetProfitMargin: '25',
  hourlyLaborCost: '0',
  deliveryBaseFee: '0',
};

const sessionRecord: SessionRecord = {
  id: SESSION_ID,
  userId: USER_A,
  securityVersion: 1,
  signInMethod: 'password',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  lastActivityAt: new Date('2026-01-01T00:00:00.000Z'),
  idleExpiresAt: new Date('2026-01-08T00:00:00.000Z'),
  absoluteExpiresAt: new Date('2026-01-31T00:00:00.000Z'),
};

@Controller('/identity-probe')
@UseGuards(ShopGuard)
class ProbeController {
  @Get() read(@CurrentActor() actor: ActorContext) {
    actor.log.info({ event: 'identity_probe' }, 'identity probe');
    return {
      user: actor.user,
      shop: actor.shop,
      role: actor.role,
      requestId: actor.requestId,
      traceId: actor.traceId,
      ipAddress: actor.ipAddress,
    };
  }
  @Get('/admin') admin(@CurrentActor() actor: ActorContext) {
    requireActorRole(actor, ['owner', 'admin']);
    return { ok: true };
  }
  @Post('/mutate') mutate(@CurrentActor() actor: ActorContext) {
    return { ok: true, shopId: actor.shop.id };
  }
}

async function fixture(
  options: {
    missingProfile?: boolean;
    missingShop?: boolean;
    databaseFailure?: boolean;
    detailedSessions?: boolean;
    withSessionRecord?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        logs.push(meta);
      },
    },
    {},
    'debug',
  );
  const verifier = {
    verify(token: string) {
      return asyncTestResult(() => {
        calls.push(`verify:${token}`);
        if (token === 'private-session-token') {
          return {
            id: USER_A,
            email: 'private@example.test',
            ...(options.withSessionRecord ? { session: sessionRecord } : {}),
          };
        }
        if (token === 'private-session-user-b') {
          return { id: USER_B, email: 'other@example.test' };
        }
        return null;
      });
    },
    ...(options.detailedSessions
      ? {
          verifyDetailed(token: string): Promise<SessionVerificationResult> {
            return asyncTestResult(() => {
              calls.push(`verifyDetailed:${token}`);
              if (token === 'private-session-token') {
                return {
                  status: 'active',
                  user: {
                    id: USER_A,
                    email: 'private@example.test',
                    ...(options.withSessionRecord
                      ? { session: sessionRecord }
                      : {}),
                  },
                };
              }
              if (token === 'expired-session-token') {
                return { status: 'expired' };
              }
              if (token === 'changed-session-token') {
                return { status: 'changed' };
              }
              return { status: 'invalid' };
            });
          },
        }
      : {}),
  };
  @Module({
    imports: [
      IdentityModule.register({
        sessionVerifier: verifier,
        repository: {
          findProfile(userId: string) {
            return asyncTestResult(() => {
              calls.push(`profile:${userId}`);
              return options.missingProfile
                ? null
                : { fullName: 'Private Person', avatarUrl: null };
            });
          },
          findMembership(userId: string, shopId: string) {
            return asyncTestResult(() => {
              calls.push(`member:${userId}:${shopId}`);
              if (options.databaseFailure)
                throw new Error(
                  'private database credential and session-token',
                );
              return userId === USER_A && shopId === SHOP_A
                ? { shopId, role: 'member' as const }
                : null;
            });
          },
          findShop(shopId: string) {
            return asyncTestResult(() => {
              calls.push(`shop:${shopId}`);
              return shopId === SHOP_A && !options.missingShop ? shop : null;
            });
          },
        },
      }),
    ],
    controllers: [ProbeController],
  })
  class ProbeModule {
    readonly marker = true;
  }
  const app = await createHttpApplication(ProbeModule, {
    origins: [...sessionOrigins],
    bodyLimit: 1024,
    rateLimit: { max: 100, windowMs: 60_000 },
    logger,
  });
  return { app, calls, logs, server: app.getHttpServer() };
}

test('shop guard rejects missing and malformed credentials before external I/O', async () => {
  const { app, calls, logs, server } = await fixture();
  try {
    for (const authorization of [
      undefined,
      'Basic token',
      'Bearer',
      'Bearer token extra',
    ]) {
      const req = request(server)
        .get('/identity-probe')
        .set('x-shop-id', SHOP_A);
      if (authorization) req.set('Authorization', authorization);
      const response = await req;
      assert.equal(response.status, 401);
      assert.equal(
        readTestResponseField(response.body, 'error', 'code'),
        'UNAUTHORIZED',
      );
      const diagnosticId = readTestResponseField(
        response.body,
        'error',
        'diagnosticId',
      );
      assert.equal(typeof diagnosticId, 'string');
      assert.match(String(diagnosticId), UUID_RE);
      assert.equal(
        readTestResponseField(response.body, 'error', 'traceId'),
        undefined,
      );
      const completion = logs.find(
        (line) =>
          line.event === 'http_request_completed' &&
          line.diagnosticId === diagnosticId,
      );
      assert.ok(completion);
      assert.equal(completion.reason, 'missing_session');
      assert.equal(completion.userId, undefined);
      assert.equal(completion.shopId, undefined);
    }
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('shop guard rejects expired sessions, missing shops and foreign shops without fallback', async () => {
  const { app, calls, logs, server } = await fixture();
  try {
    const invalid = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=expired')
      .set('x-shop-id', SHOP_A);
    assert.equal(invalid.status, 401);
    assert.deepEqual(calls, ['verify:expired']);
    const invalidCompletion = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId ===
          readTestResponseField(invalid.body, 'error', 'diagnosticId'),
    );
    assert.ok(invalidCompletion);
    assert.equal(invalidCompletion.reason, 'unknown');
    assert.equal(invalidCompletion.userId, undefined);
    assert.equal(invalidCompletion.shopId, undefined);

    const missing = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token');
    assert.equal(missing.status, 400);
    assert.equal(
      readTestResponseField(missing.body, 'error', 'code'),
      'MISSING_SHOP_ID',
    );
    const missingCompletion = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId ===
          readTestResponseField(missing.body, 'error', 'diagnosticId'),
    );
    assert.ok(missingCompletion);
    assert.equal(missingCompletion.reason, 'invalid_input');
    assert.equal(missingCompletion.userId, USER_A);
    assert.equal(missingCompletion.shopId, undefined);

    const foreign = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_B);
    assert.equal(foreign.status, 403);
    assert.equal(
      readTestResponseField(foreign.body, 'error', 'code'),
      'FORBIDDEN',
    );
    assert.ok(!calls.includes(`shop:${SHOP_B}`));
    assert.ok(!JSON.stringify(foreign.body).includes('Kitchen'));
    const foreignCompletion = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId ===
          readTestResponseField(foreign.body, 'error', 'diagnosticId'),
    );
    assert.ok(foreignCompletion);
    assert.equal(foreignCompletion.reason, 'permission_denied');
    assert.equal(foreignCompletion.userId, USER_A);
    assert.equal(foreignCompletion.shopId, undefined);
    assert.ok(!JSON.stringify(logs).includes(SHOP_B));
  } finally {
    await app.close();
  }
});

test('valid membership attaches established identity and keeps denied requests isolated', async () => {
  const { app, server, logs } = await fixture();
  try {
    const response = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_A)
      .set('X-Trace-Id', 'identity-trace');
    assert.equal(response.status, 200);
    assert.deepEqual(readTestResponseField(response.body, 'user'), {
      id: USER_A,
      email: 'private@example.test',
      fullName: 'Private Person',
      avatarUrl: null,
    });
    assert.deepEqual(readTestResponseField(response.body, 'shop'), shop);
    assert.equal(readTestResponseField(response.body, 'role'), 'member');
    const requestId = readTestResponseField(response.body, 'requestId');
    assert.match(String(requestId), UUID_RE);
    assert.notEqual(
      readTestResponseField(response.body, 'traceId'),
      'identity-trace',
    );
    assert.ok(readTestResponseField(response.body, 'ipAddress'));

    const successLog = logs.find(
      (line) =>
        line.event === 'http_request_completed' && line.requestId === requestId,
    );
    assert.ok(successLog);
    assert.equal(successLog.userId, USER_A);
    assert.equal(successLog.shopId, SHOP_A);

    const failed = await request(server)
      .get('/identity-probe')
      .set('X-Trace-Id', 'unauthenticated-trace');
    assert.equal(failed.status, 401);
    const failedDiagnosticId = readTestResponseField(
      failed.body,
      'error',
      'diagnosticId',
    );
    assert.notEqual(failedDiagnosticId, requestId);
    const failedLog = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId === failedDiagnosticId,
    );
    assert.ok(failedLog);
    assert.equal(failedLog.reason, 'missing_session');
    assert.equal(failedLog.userId, undefined);
    assert.equal(failedLog.shopId, undefined);

    const serialized = JSON.stringify(logs);
    for (const secret of [
      'private-session-token',
      'private@example.test',
      'Private Person',
      'identity-trace',
      'unauthenticated-trace',
    ])
      assert.ok(!serialized.includes(secret));
  } finally {
    await app.close();
  }
});

test('verified session expiry, change, origin and CSRF denials classify at the source', async () => {
  const allowedOrigin = sessionOrigins[0] ?? 'https://app.example.test';
  const addedOrigin = sessionOrigins.length === 0;
  if (addedOrigin) sessionOrigins.push(allowedOrigin);
  const { app, server, logs } = await fixture({
    detailedSessions: true,
    withSessionRecord: true,
  });
  const badCsrf = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const goodCsrf = csrfProof('private-session-token', 'session');
  try {
    const expired = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=expired-session-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(expired.status, 401);

    const changed = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=changed-session-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(changed.status, 401);

    const unknown = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=unrecognized-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(unknown.status, 401);

    const sessionMismatch = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-session-id', OTHER_SESSION_ID)
      .set('x-shop-id', SHOP_A);
    assert.equal(sessionMismatch.status, 401);

    const originDenied = await request(server)
      .post('/identity-probe/mutate')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('Origin', 'https://untrusted.example.test')
      .set('x-csrf-token', goodCsrf)
      .set('x-shop-id', SHOP_A);
    assert.equal(originDenied.status, 403);

    const csrfDenied = await request(server)
      .post('/identity-probe/mutate')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('Origin', allowedOrigin)
      .set('x-csrf-token', badCsrf)
      .set('x-shop-id', SHOP_A);
    assert.equal(csrfDenied.status, 403);

    const lookup = (res: request.Response) =>
      logs.find(
        (line) =>
          line.event === 'http_request_completed' &&
          line.diagnosticId ===
            readTestResponseField(res.body, 'error', 'diagnosticId'),
      );

    assert.equal(lookup(expired)?.reason, 'expired_session');
    assert.equal(lookup(changed)?.reason, 'changed_session');
    assert.equal(lookup(unknown)?.reason, 'unknown');
    assert.equal(lookup(sessionMismatch)?.reason, 'changed_session');
    assert.equal(lookup(originDenied)?.reason, 'origin_denied');
    assert.equal(lookup(csrfDenied)?.reason, 'csrf_denied');

    for (const res of [
      expired,
      changed,
      unknown,
      sessionMismatch,
      originDenied,
      csrfDenied,
    ]) {
      const record = lookup(res);
      assert.ok(record);
      assert.equal(record.userId, undefined);
      assert.equal(record.shopId, undefined);
    }

    const serialized = JSON.stringify(logs);
    for (const secret of [
      'expired-session-token',
      'changed-session-token',
      'unrecognized-token',
      'private-session-token',
      badCsrf,
      goodCsrf,
      SESSION_ID,
      OTHER_SESSION_ID,
      'private@example.test',
    ]) {
      assert.ok(!serialized.includes(secret), `leaked ${secret}`);
    }
  } finally {
    if (addedOrigin) sessionOrigins.pop();
    await app.close();
  }
});

test('interleaved authorized and denied requests keep request IDs and tenant context isolated', async () => {
  const { app, server, logs } = await fixture();
  try {
    const [authorized, deniedMissing, deniedForeign] = await Promise.all([
      request(server)
        .get('/identity-probe')
        .set('Cookie', '__Host-neuton-session=private-session-token')
        .set('x-shop-id', SHOP_A),
      request(server).get('/identity-probe').set('x-shop-id', SHOP_A),
      request(server)
        .get('/identity-probe')
        .set('Cookie', '__Host-neuton-session=private-session-user-b')
        .set('x-shop-id', SHOP_A),
    ]);

    assert.equal(authorized.status, 200);
    assert.equal(deniedMissing.status, 401);
    assert.equal(deniedForeign.status, 403);

    const authId = String(readTestResponseField(authorized.body, 'requestId'));
    const missingId = String(
      readTestResponseField(deniedMissing.body, 'error', 'diagnosticId'),
    );
    const foreignId = String(
      readTestResponseField(deniedForeign.body, 'error', 'diagnosticId'),
    );
    assert.equal(new Set([authId, missingId, foreignId]).size, 3);

    const authLog = logs.find(
      (line) =>
        line.event === 'http_request_completed' && line.requestId === authId,
    );
    const missingLog = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId === missingId,
    );
    const foreignLog = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId === foreignId,
    );

    assert.ok(authLog && missingLog && foreignLog);
    assert.equal(authLog.userId, USER_A);
    assert.equal(authLog.shopId, SHOP_A);
    assert.equal(missingLog.reason, 'missing_session');
    assert.equal(missingLog.userId, undefined);
    assert.equal(missingLog.shopId, undefined);
    assert.equal(foreignLog.reason, 'permission_denied');
    assert.equal(foreignLog.userId, USER_B);
    assert.equal(foreignLog.shopId, undefined);
  } finally {
    await app.close();
  }
});

test('service role policy rejects members independently of controller metadata', async () => {
  const { app, server, logs } = await fixture();
  try {
    const response = await request(server)
      .get('/identity-probe/admin')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(response.status, 403);
    assert.equal(
      readTestResponseField(response.body, 'error', 'code'),
      'FORBIDDEN',
    );
    const completion = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId ===
          readTestResponseField(response.body, 'error', 'diagnosticId'),
    );
    assert.ok(completion);
    assert.equal(completion.reason, 'permission_denied');
    assert.equal(completion.userId, USER_A);
    assert.equal(completion.shopId, SHOP_A);
  } finally {
    await app.close();
  }
});

test('missing profiles remain nullable and orphaned memberships cannot create an actor', async () => {
  const missingProfile = await fixture({ missingProfile: true });
  try {
    const response = await request(missingProfile.server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(response.status, 200);
    assert.equal(
      readTestResponseField(response.body, 'user', 'fullName'),
      null,
    );
    assert.equal(
      readTestResponseField(response.body, 'user', 'avatarUrl'),
      null,
    );
  } finally {
    await missingProfile.app.close();
  }
  const missingShop = await fixture({ missingShop: true });
  try {
    const response = await request(missingShop.server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_A);
    assert.equal(response.status, 403);
    assert.equal(
      readTestResponseField(response.body, 'error', 'message'),
      'Shop not found',
    );
    assert.ok(!missingShop.logs.some((line) => line.event === 'legacy_log'));
    const completion = missingShop.logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId ===
          readTestResponseField(response.body, 'error', 'diagnosticId'),
    );
    assert.ok(completion);
    assert.equal(completion.reason, 'permission_denied');
    assert.equal(completion.userId, USER_A);
    assert.equal(completion.shopId, undefined);
  } finally {
    await missingShop.app.close();
  }
});

test('identity dependency failures preserve generic error responses and safe diagnostics', async () => {
  const { app, server, logs } = await fixture({ databaseFailure: true });
  try {
    const response = await request(server)
      .get('/identity-probe')
      .set('Cookie', '__Host-neuton-session=private-session-token')
      .set('x-shop-id', SHOP_A)
      .set('X-Trace-Id', 'identity-failure');
    assert.equal(response.status, 500);
    const diagnosticId = readTestResponseField(
      response.body,
      'error',
      'diagnosticId',
    );
    assert.match(String(diagnosticId), UUID_RE);
    assert.deepEqual(response.body, {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong',
        diagnosticId,
      },
    });
    const failure = logs.find(
      (line) =>
        line.event === 'http_request_completed' &&
        line.diagnosticId === diagnosticId,
    );
    assert.ok(failure);
    assert.equal(failure.reason, 'unexpected_error');
    assert.equal(failure.errorCode, 'INTERNAL_ERROR');
    assert.equal(failure.userId, USER_A);
    assert.equal(failure.shopId, undefined);
    for (const secret of [
      'private-session-token',
      'private database credential',
      'private@example.test',
      'identity-failure',
    ]) {
      assert.ok(!JSON.stringify(logs).includes(secret));
    }
  } finally {
    await app.close();
  }
});

test('malformed shop ids fail as client input before persistence', async () => {
  const { app, calls, logs, server } = await fixture();
  try {
    for (const shopId of ['not-a-uuid', `${SHOP_A},${SHOP_B}`]) {
      const response = await request(server)
        .get('/identity-probe')
        .set('Cookie', '__Host-neuton-session=private-session-token')
        .set('x-shop-id', shopId);
      assert.equal(response.status, 400);
      assert.equal(
        readTestResponseField(response.body, 'error', 'code'),
        'BAD_REQUEST',
      );
      const completion = logs.find(
        (line) =>
          line.event === 'http_request_completed' &&
          line.diagnosticId ===
            readTestResponseField(response.body, 'error', 'diagnosticId'),
      );
      assert.ok(completion);
      assert.equal(completion.reason, 'invalid_input');
      assert.equal(completion.userId, USER_A);
      assert.equal(completion.shopId, undefined);
    }
    assert.ok(calls.every((call) => call === 'verify:private-session-token'));
  } finally {
    await app.close();
  }
});
