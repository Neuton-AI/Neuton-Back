import './support/testEnv.js';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Module } from '@nestjs/common';
import request from 'supertest';

const origin = 'https://app.example.test';
process.env.APP_ORIGIN = origin;

const validState = 'A'.repeat(43);
const validCompletionId = 'B'.repeat(43);
const sessionSecretValue = 'fixture-session-secret';

function loadEnv(overrides: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      Reflect.deleteProperty(childEnv, key);
    } else {
      childEnv[key] = value;
    }
  }
  return spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      'import { env } from "./src/env.ts"; console.log(JSON.stringify({ path: env.GOOGLE_LINK_REDIRECT_PATH }));',
    ],
    { env: childEnv, encoding: 'utf8', windowsHide: true },
  );
}

test('GOOGLE_LINK_REDIRECT_PATH defaults to /settings/security and validates safe relative paths', async () => {
  const { googleLinkRedirectPathSchema } = await import('../src/env.js');

  assert.equal(
    googleLinkRedirectPathSchema.parse(undefined),
    '/settings/security',
  );
  assert.equal(googleLinkRedirectPathSchema.parse(''), '/settings/security');
  assert.equal(googleLinkRedirectPathSchema.parse('   '), '/settings/security');
  assert.equal(
    googleLinkRedirectPathSchema.parse('/settings/security'),
    '/settings/security',
  );
  assert.equal(googleLinkRedirectPathSchema.parse('/profile'), '/profile');
  assert.equal(googleLinkRedirectPathSchema.parse('/'), '/');

  const invalidPaths = [
    '//evil.example/settings',
    '//evil.example',
    'https://evil.example/settings',
    'http://localhost:5173/settings',
    'settings/security',
    '/\\evil.example',
    '/settings/security?next=/evil',
    '/settings/security#fragment',
    '/settings/security\r\nX-Injected: 1',
    ' /settings/security',
  ];

  for (const candidate of invalidPaths) {
    const parsed = googleLinkRedirectPathSchema.safeParse(candidate);
    assert.equal(
      parsed.success,
      false,
      `Expected "${candidate}" to be rejected`,
    );
  }
});

test('env startup enforces GOOGLE_LINK_REDIRECT_PATH default, custom relative override, and rejects unsafe values', () => {
  const defaultRun = loadEnv({ GOOGLE_LINK_REDIRECT_PATH: undefined });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.deepEqual(JSON.parse(defaultRun.stdout.trim()), {
    path: '/settings/security',
  });

  const customRun = loadEnv({ GOOGLE_LINK_REDIRECT_PATH: '/custom/security' });
  assert.equal(customRun.status, 0, customRun.stderr);
  assert.deepEqual(JSON.parse(customRun.stdout.trim()), {
    path: '/custom/security',
  });

  for (const unsafe of [
    '//evil.example',
    'https://evil.example/settings',
    'settings/security',
  ]) {
    const rejected = loadEnv({ GOOGLE_LINK_REDIRECT_PATH: unsafe });
    assert.equal(rejected.status, 1, `Expected "${unsafe}" to fail startup`);
    assert.match(rejected.stderr, /GOOGLE_LINK_REDIRECT_PATH/);
  }
});

test('AuthController uses default GOOGLE_LINK_REDIRECT_PATH (/settings/security) for link callback and completion', async () => {
  const { createHttpApplication } = await import('../src/http/application.js');
  const { LoggerImpl } = await import('../src/lib/logger/index.js');
  const { AuthController } = await import(
    '../src/modules/identity/auth.controller.js'
  );
  const { AuthService } = await import(
    '../src/modules/identity/auth.service.js'
  );
  const { SessionService } = await import(
    '../src/modules/identity/session.service.js'
  );
  const { GoogleFlowService } = await import(
    '../src/modules/identity/google-flow.service.js'
  );
  const { csrfProof } = await import('../src/modules/identity/session-http.js');

  const fakeSession = {
    id: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'baker@example.test',
    fullName: 'Baker',
    avatarUrl: null,
    hasPassword: true,
    securityVersion: 0,
    idleExpiresAt: new Date(Date.now() + 60_000),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000),
  };

  let callbackResult: { completionId: string } | { error: string } | 'throw' = {
    completionId: validCompletionId,
  };

  const googleStub = {
    callback() {
      if (callbackResult === 'throw') {
        return Promise.reject(new Error('upstream failure'));
      }
      return Promise.resolve(callbackResult);
    },
    completeLink() {
      return Promise.resolve('linked');
    },
  };

  const sessionStub = {
    resolve(secret: string | undefined) {
      return Promise.resolve(
        secret === sessionSecretValue ? fakeSession : null,
      );
    },
  };

  @Module({
    controllers: [AuthController],
    providers: [
      { provide: AuthService, useValue: {} },
      { provide: SessionService, useValue: sessionStub },
      { provide: GoogleFlowService, useValue: googleStub },
    ],
  })
  class TestAuthModule {
    readonly marker = true;
  }

  const logger = new LoggerImpl({ write: () => undefined }, {}, 'error');
  const app = await createHttpApplication(TestAuthModule, {
    origins: [origin],
    bodyLimit: 1024,
    rateLimit: { max: 100, windowMs: 60_000 },
    logger,
  });

  try {
    const api = request(app.getHttpServer());
    const cookieHeader = `__Host-neuton-session=${sessionSecretValue}`;

    callbackResult = { error: 'canceled' };
    await api
      .get('/api/v1/auth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ state: validState, error: 'access_denied' })
      .expect(303)
      .expect('Location', '/settings/security?google=canceled');

    callbackResult = { error: 'retry' };
    await api
      .get('/api/v1/auth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ state: validState, code: 'bad-code' })
      .expect(303)
      .expect('Location', '/settings/security?google=retry');

    callbackResult = 'throw';
    await api
      .get('/api/v1/auth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ state: validState, code: 'trigger-error' })
      .expect(303)
      .expect('Location', '/settings/security?google=unavailable');

    callbackResult = { completionId: validCompletionId };
    await api
      .get('/api/v1/auth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ state: validState, code: 'good-code' })
      .expect(303)
      .expect(
        'Location',
        `/auth/complete#completionId=${validCompletionId}&purpose=link`,
      );

    const completed = await api
      .post('/api/v1/auth/google/complete')
      .set('Origin', origin)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', csrfProof(sessionSecretValue, 'session'))
      .send({ purpose: 'link', completionId: validCompletionId })
      .expect(200);

    assert.deepEqual(completed.body, {
      outcome: 'linked',
      destination: '/settings/security',
    });
  } finally {
    await app.close();
  }
});

test('AuthController honors custom GOOGLE_LINK_REDIRECT_PATH override for callback and completion', () => {
  const script = `
    import 'reflect-metadata';
    import assert from 'node:assert/strict';
    import { Module } from '@nestjs/common';
    import request from 'supertest';
    import { createHttpApplication } from './src/http/application.ts';
    import { LoggerImpl } from './src/lib/logger/index.ts';
    import { AuthController } from './src/modules/identity/auth.controller.ts';
    import { AuthService } from './src/modules/identity/auth.service.ts';
    import { SessionService } from './src/modules/identity/session.service.ts';
    import { GoogleFlowService } from './src/modules/identity/google-flow.service.ts';
    import { csrfProof } from './src/modules/identity/session-http.ts';

    const origin = process.env.APP_ORIGIN;
    const secret = 'fixture-session-secret';
    const fakeSession = {
      id: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      email: 'baker@example.test',
      fullName: 'Baker',
      avatarUrl: null,
      hasPassword: true,
      securityVersion: 0,
      idleExpiresAt: new Date(Date.now() + 60_000),
      absoluteExpiresAt: new Date(Date.now() + 3_600_000),
    };
    let nextResult = { error: 'canceled' };

    class CustomRedirectModule {}
    Module({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: {} },
        { provide: SessionService, useValue: { async resolve(v) { return v === secret ? fakeSession : null; } } },
        {
          provide: GoogleFlowService,
          useValue: {
            async callback() { return nextResult; },
            async completeLink() { return 'linked'; },
          },
        },
      ],
    })(CustomRedirectModule);

    const logger = new LoggerImpl({ write: () => {} }, {}, 'error');
    const app = await createHttpApplication(CustomRedirectModule, {
      origins: [origin],
      bodyLimit: 1024,
      rateLimit: { max: 100, windowMs: 60_000 },
      logger,
    });
    try {
      const api = request(app.getHttpServer());
      const cookieHeader = '__Host-neuton-session=' + secret;
      await api.get('/api/v1/auth/google/callback')
        .set('Cookie', cookieHeader)
        .query({ state: 'A'.repeat(43), error: 'access_denied' })
        .expect(303)
        .expect('Location', '/account/security?google=canceled');

      nextResult = { error: 'retry' };
      await api.get('/api/v1/auth/google/callback')
        .set('Cookie', cookieHeader)
        .query({ state: 'A'.repeat(43), code: 'bad' })
        .expect(303)
        .expect('Location', '/account/security?google=retry');

      const completed = await api.post('/api/v1/auth/google/complete')
        .set('Origin', origin)
        .set('Cookie', cookieHeader)
        .set('X-CSRF-Token', csrfProof(secret, 'session'))
        .send({ purpose: 'link', completionId: 'B'.repeat(43) })
        .expect(200);
      assert.deepEqual(completed.body, { outcome: 'linked', destination: '/account/security' });
    } finally {
      await app.close();
    }
  `;

  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    {
      env: {
        ...process.env,
        APP_ORIGIN: origin,
        GOOGLE_LINK_REDIRECT_PATH: '/account/security',
      },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
