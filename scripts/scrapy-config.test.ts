import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function loadConfig(overrides: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval',
    'import { env } from "./src/env.ts"; console.log(env.SCRAPY_SEARCH_COUNTRY);'], {
    env: { ...process.env, ...overrides },
    encoding: 'utf8',
  });
}

test('Scrapy config canonicalizes a mixed-case market', () => {
  const result = loadConfig({ SCRAPY_SEARCH_COUNTRY: 'iL' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'IL');
});

test('Scrapy config rejects missing or invalid credentials, country, and insecure deployed URLs', () => {
  for (const country of [undefined, '', 'IL ', '1L', 'ÉL', 'ISR']) {
    const result = loadConfig({ SCRAPY_SEARCH_COUNTRY: country });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SCRAPY_SEARCH_COUNTRY/);
  }
  for (const key of [undefined, ' ']) {
    const result = loadConfig({ SCRAPY_API_KEY: key });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SCRAPY_API_KEY/);
  }
  const insecure = loadConfig({ SCRAPY_API_BASE_URL: 'http://scrapy.example' });
  assert.equal(insecure.status, 1);
  assert.match(insecure.stderr, /SCRAPY_API_BASE_URL/);
});
