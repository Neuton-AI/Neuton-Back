import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPaddlePlan, type PaddlePayment, type PaddleSubscription } from '../src/modules/billing/paddleEntitlement.js';

const now = new Date('2026-11-29T21:58:10Z');
const teamPeriod = { startsAt: new Date('2026-11-29T21:24:14Z'), endsAt: new Date('2026-12-29T21:24:14Z') };
const soloPeriod = { startsAt: new Date('2026-11-29T21:57:40Z'), endsAt: new Date('2026-12-29T21:57:40Z') };
const checkout: PaddlePayment = { id: 'team-checkout', plan: 'team', period: teamPeriod };
const renewal: PaddlePayment = { id: 'solo-renewal', plan: 'solo', period: soloPeriod };
const subscription: PaddleSubscription = { id: 'subscription', customerId: 'customer', status: 'active',
  plan: 'solo', period: teamPeriod, cancellationAt: null };

test('provider item replacement preserves paid Team until the completed Solo renewal', () => {
  assert.deepEqual(projectPaddlePlan(subscription, checkout, [], now), { plan: 'team', payment: checkout, accessUntil: teamPeriod.endsAt });
  const ongoing = { ...subscription, period: soloPeriod };
  assert.deepEqual(projectPaddlePlan(ongoing, checkout, [checkout, renewal], now),
    { plan: 'solo', payment: renewal, accessUntil: soloPeriod.endsAt });
  assert.equal(projectPaddlePlan(ongoing, checkout, [renewal], new Date('2026-11-29T21:57:39Z')).plan, 'team');
});

test('no valid payment or terminal subscription gives Free, regardless of paid event order', () => {
  assert.equal(projectPaddlePlan(subscription, null, [], now).plan, 'free');
  assert.equal(projectPaddlePlan({ ...subscription, plan: undefined }, null, [renewal], now).plan, 'free');
  assert.equal(projectPaddlePlan({ ...subscription, status: 'canceled' }, checkout, [renewal], now).plan, 'free');
  const cancellationAt = new Date('2026-11-29T21:58:11Z');
  assert.equal(projectPaddlePlan({ ...subscription, cancellationAt }, checkout, [], now).accessUntil, cancellationAt);
  assert.equal(projectPaddlePlan({ ...subscription, cancellationAt }, checkout, [], cancellationAt).plan, 'free');
});
