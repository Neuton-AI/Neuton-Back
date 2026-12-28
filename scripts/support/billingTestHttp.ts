import assert from 'node:assert/strict';
import { z } from 'zod';
import { requireTestValue } from './requireTestValue.js';
import { readTestResponseField } from './testResponse.js';

export function billingCookiePairs(header: unknown): string[] {
  return z
    .array(z.string())
    .parse(header)
    .map((cookie) => requireTestValue(cookie.split(';')[0]));
}

export function billingResponseString(
  body: unknown,
  ...path: string[]
): string {
  return z.string().parse(readTestResponseField(body, ...path));
}

export function readBillingRequestJson(body: unknown): unknown {
  assert.ok(typeof body === 'string', 'Expected a JSON request body');
  return JSON.parse(body);
}
