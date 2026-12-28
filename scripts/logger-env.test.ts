import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function bootEnv(overrides: Record<string, string | undefined>) {
  const env = { ...process.env };
  delete env.GRAFANA_LOKI_TOKEN;
  delete env.SEND_LOCAL_LOGS;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(env, key);
    else env[key] = value;
  }
  return spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `await import('./src/env.ts');`,
    ],
    { env, encoding: 'utf8', windowsHide: true },
  );
}

function assertBoots(overrides: Record<string, string | undefined>) {
  const result = bootEnv(overrides);
  assert.equal(result.status, 0, result.stderr);
}

function assertRejectsToken(overrides: Record<string, string | undefined>) {
  const result = bootEnv(overrides);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid environment configuration/);
  assert.match(result.stderr, /GRAFANA_LOKI_TOKEN/);
}

test('production requires GRAFANA_LOKI_TOKEN regardless of SEND_LOCAL_LOGS', () => {
  assertRejectsToken({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
  });
  assertRejectsToken({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    SEND_LOCAL_LOGS: 'false',
  });
  assertBoots({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    GRAFANA_LOKI_TOKEN: 'token',
  });
});

test('production token validation is not skipped when APP_ORIGIN is missing', () => {
  const result = bootEnv({ NODE_ENV: 'production', APP_ORIGIN: undefined });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GRAFANA_LOKI_TOKEN/);
  assert.match(result.stderr, /APP_ORIGIN/);
});

for (const nodeEnv of ['development', 'test']) {
  test(`${nodeEnv} requires GRAFANA_LOKI_TOKEN only when SEND_LOCAL_LOGS is true`, () => {
    assertBoots({ NODE_ENV: nodeEnv });
    assertBoots({ NODE_ENV: nodeEnv, SEND_LOCAL_LOGS: 'false' });
    assertRejectsToken({ NODE_ENV: nodeEnv, SEND_LOCAL_LOGS: 'true' });
    assertRejectsToken({
      NODE_ENV: nodeEnv,
      SEND_LOCAL_LOGS: 'true',
      GRAFANA_LOKI_TOKEN: '   ',
    });
    assertBoots({
      NODE_ENV: nodeEnv,
      SEND_LOCAL_LOGS: 'true',
      GRAFANA_LOKI_TOKEN: 'token',
    });
  });
}
