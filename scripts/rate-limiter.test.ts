import './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { Redis } from 'ioredis';
import request from 'supertest';
import {
  type ActionRateLimiter,
  createActionRateLimiter,
  MemoryActionRateLimiter,
  type RateLimitWindow,
  RedisActionRateLimiter,
} from '../src/lib/rateLimiter.js';
import { testApplication } from './support/httpClient.js';
import { requireTestValue } from './support/requireTestValue.js';
import { readTestResponseField } from './support/testResponse.js';

const redisUrl = process.env.NEUTON_TEST_REDIS_URL;

test('MemoryActionRateLimiter enforces sliding windows atomically across multiple keys', async () => {
  let now = 1_000_000;
  const limiter = new MemoryActionRateLimiter(() => now);
  const userWindow: RateLimitWindow = {
    key: 'user:u1',
    limit: 2,
    windowMs: 10_000,
  };
  const shopWindow: RateLimitWindow = {
    key: 'shop:s1',
    limit: 2,
    windowMs: 60_000,
  };

  // Exhaust shop window using a different user first
  assert.deepEqual(
    await limiter.consume([
      { key: 'user:u2', limit: 2, windowMs: 10_000 },
      shopWindow,
    ]),
    { allowed: true, retryAfterSeconds: 0 },
  );
  now += 1_000;
  assert.deepEqual(
    await limiter.consume([
      { key: 'user:u2', limit: 2, windowMs: 10_000 },
      shopWindow,
    ]),
    { allowed: true, retryAfterSeconds: 0 },
  );

  // Shop window is full -> u1 is denied and u1's bucket must NOT be incremented
  const blocked = await limiter.consume([userWindow, shopWindow]);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 59);

  // Advance past shop window; u1 should still have its full quota of 2
  now += 60_000;
  const roomyShopWindow: RateLimitWindow = { ...shopWindow, limit: 5 };
  assert.equal(
    (await limiter.consume([userWindow, roomyShopWindow])).allowed,
    true,
  );
  assert.equal(
    (await limiter.consume([userWindow, roomyShopWindow])).allowed,
    true,
  );
  const userBlocked = await limiter.consume([userWindow, roomyShopWindow]);
  assert.equal(userBlocked.allowed, false);
  assert.equal(userBlocked.retryAfterSeconds, 10);

  // Advance past u1's 10s window -> allowed again
  now += 10_001;
  assert.equal(
    (await limiter.consume([userWindow, roomyShopWindow])).allowed,
    true,
  );
});

test('RedisActionRateLimiter passes hash-tagged keys and window args to Lua eval', async () => {
  const calls: Array<{ numKeys: number; args: unknown[] }> = [];
  const fakeRedis = {
    eval: (
      _script: string,
      numKeys: number,
      ...args: Array<string | number>
    ) => {
      calls.push({ numKeys, args });
      if (calls.length === 1) return Promise.resolve([1, 0]);
      if (calls.length === 2) return Promise.resolve([0, 42_500]);
      return Promise.resolve('bad-result');
    },
  };
  const limiter = new RedisActionRateLimiter(fakeRedis, 'shop-team-invites');
  const windows: RateLimitWindow[] = [
    { key: 'user:u1', limit: 10, windowMs: 900_000 },
    { key: 'shop:s1', limit: 20, windowMs: 3_600_000 },
  ];

  const first = await limiter.consume(windows);
  assert.deepEqual(first, { allowed: true, retryAfterSeconds: 0 });
  const [firstCall] = calls;
  assert.ok(firstCall);
  assert.equal(firstCall.numKeys, 2);
  assert.equal(firstCall.args[0], 'neuton:rl:{shop-team-invites}:user:u1');
  assert.equal(firstCall.args[1], 'neuton:rl:{shop-team-invites}:shop:s1');
  assert.equal(firstCall.args[3], 10);
  assert.equal(firstCall.args[4], 900_000);
  assert.equal(firstCall.args[5], 20);
  assert.equal(firstCall.args[6], 3_600_000);

  const second = await limiter.consume(windows);
  assert.deepEqual(second, { allowed: false, retryAfterSeconds: 43 });

  await assert.rejects(
    limiter.consume(windows),
    /Unexpected action rate limiter/,
  );
});

test('createActionRateLimiter defaults to MemoryActionRateLimiter in test mode', () => {
  const limiter = createActionRateLimiter({ namespace: 'test-mode' });
  assert.ok(limiter instanceof MemoryActionRateLimiter);
});

test('auth action routes use shared ActionRateLimiter while ordinary GET routes do not', async () => {
  @Controller()
  class DummyController {
    @Get('health')
    health() {
      return { ok: true };
    }
    @Post('api/v1/auth/signup')
    signup() {
      return { ok: true };
    }
    @Post('api/v1/auth/password/add')
    addPassword() {
      return { ok: true };
    }
    @Post('api/v1/profile/password')
    changePassword() {
      return { ok: true };
    }
  }
  @Module({ controllers: [DummyController] })
  class DummyModule {
    readonly marker = true;
  }

  const consumedKeys: string[] = [];
  let allow = true;
  const spyLimiter: ActionRateLimiter = {
    consume(windows) {
      for (const window of windows) consumedKeys.push(window.key);
      return Promise.resolve(
        allow
          ? { allowed: true, retryAfterSeconds: 0 }
          : { allowed: false, retryAfterSeconds: 30 },
      );
    },
  };

  const app = await testApplication(DummyModule, [], {
    authActionRateLimiter: spyLimiter,
  });
  try {
    const api = request(app.getHttpServer());
    await api.get('/health').expect(200);
    assert.deepEqual(consumedKeys, []);

    for (const path of [
      '/api/v1/auth/signup',
      '/api/v1/auth/password/add',
      '/api/v1/profile/password',
    ]) {
      allow = true;
      await api.post(path).send({}).expect(201);
      allow = false;
      const limited = await api.post(path).send({}).expect(429);
      assert.equal(
        readTestResponseField(limited.body, 'error', 'code'),
        'RATE_LIMIT_EXCEEDED',
      );
      assert.equal(limited.headers['retry-after'], '30');
    }
    assert.equal(consumedKeys.length, 6);
  } finally {
    await app.close();
  }
});

test('RedisActionRateLimiter enforces shared sliding windows across Redis clients', {
  skip:
    !redisUrl &&
    'set NEUTON_TEST_REDIS_URL to an isolated loopback Redis instance',
  timeout: 10_000,
}, async (t) => {
  const namespace = `test-rl-${randomUUID()}`;
  const keyPrefix = `neuton:rl:{${namespace}}`;
  const options = {
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 1000,
    lazyConnect: true,
  };
  const firstClient = new Redis(requireTestValue(redisUrl), options);
  const secondClient = new Redis(requireTestValue(redisUrl), options);
  t.after(async () => {
    try {
      if (firstClient.status === 'ready') {
        let cursor = '0';
        const keys: string[] = [];
        do {
          const [nextCursor, batch] = await firstClient.scan(
            cursor,
            'MATCH',
            `${keyPrefix}:*`,
          );
          cursor = nextCursor;
          keys.push(...batch);
        } while (cursor !== '0');
        if (keys.length) await firstClient.del(...keys);
      }
    } finally {
      firstClient.disconnect();
      secondClient.disconnect();
    }
  });
  await Promise.all([firstClient.connect(), secondClient.connect()]);
  const first = new RedisActionRateLimiter(firstClient, namespace);
  const second = new RedisActionRateLimiter(secondClient, namespace);
  const windows: RateLimitWindow[] = [
    { key: 'user:shared', limit: 2, windowMs: 30_000 },
    { key: 'shop:shared', limit: 2, windowMs: 60_000 },
  ];

  assert.equal((await first.consume(windows)).allowed, true);
  assert.equal((await second.consume(windows)).allowed, true);
  const denied = await first.consume(windows);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSeconds >= 1 && denied.retryAfterSeconds <= 30);
});
