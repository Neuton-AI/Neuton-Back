import './support/testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const sandboxSolo = 'pri_00000000000000000000000001';
const sandboxTeam = 'pri_00000000000000000000000002';
const liveSolo = 'pri_00000000000000000000000003';
process.env.PADDLE_SANDBOX_SOLO_PRICE_ID = sandboxSolo;
process.env.PADDLE_SANDBOX_TEAM_PRICE_ID = sandboxTeam;
process.env.PADDLE_LIVE_SOLO_PRICE_ID = liveSolo;
process.env.PADDLE_LIVE_TEAM_PRICE_ID = '';

const { paddlePriceForPlan, planForPaddlePrice } = await import(
  '../src/modules/billing/paddlePrices.js'
);

test('resolves configured paid prices only in their own Paddle environment', () => {
  assert.equal(paddlePriceForPlan('sandbox', 'solo'), sandboxSolo);
  assert.equal(paddlePriceForPlan('sandbox', 'team'), sandboxTeam);
  assert.equal(paddlePriceForPlan('live', 'solo'), liveSolo);
  assert.equal(paddlePriceForPlan('live', 'team'), undefined);
  assert.equal(paddlePriceForPlan('sandbox', 'free'), undefined);
  assert.equal(planForPaddlePrice('sandbox', sandboxSolo), 'solo');
  assert.equal(planForPaddlePrice('sandbox', sandboxTeam), 'team');
  assert.equal(planForPaddlePrice('live', liveSolo), 'solo');
  assert.equal(planForPaddlePrice('sandbox', liveSolo), undefined);
  assert.equal(planForPaddlePrice('live', sandboxTeam), undefined);
  assert.equal(
    planForPaddlePrice('live', 'pri_00000000000000000000000004'),
    undefined,
  );
  assert.equal(planForPaddlePrice('live', undefined), undefined);
});
