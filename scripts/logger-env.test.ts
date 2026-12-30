import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function bootEnv(overrides: Record<string, string | undefined>) {
  const env = { ...process.env };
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

test('production boots without legacy Loki credentials', () => {
  assertBoots({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    GRAFANA_LOKI_TOKEN: undefined,
    GRAFANA_LOG_URL: 'legacy-invalid-url',
    SEND_LOCAL_LOGS: 'true',
  });
});

test('production still rejects a missing app origin', () => {
  const result = bootEnv({ NODE_ENV: 'production', APP_ORIGIN: undefined });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /APP_ORIGIN/);
});
