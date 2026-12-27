import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type PaddleAdjustment,
  type PaddlePayment,
  type PaddleSubscription,
  projectPaddlePlan,
  refundCancellationMode,
} from '../src/modules/billing/paddleEntitlement.js';
import { requireTestValue } from './support/requireTestValue.js';

const now = new Date('2026-11-29T21:58:10Z');
const teamPeriod = {
  startsAt: new Date('2026-11-29T21:24:14Z'),
  endsAt: new Date('2026-12-29T21:24:14Z'),
};
const soloPeriod = {
  startsAt: new Date('2026-11-29T21:57:40Z'),
  endsAt: new Date('2026-12-29T21:57:40Z'),
};
const checkout: PaddlePayment = {
  id: 'team-checkout',
  plan: 'team',
  period: teamPeriod,
};
const renewal: PaddlePayment = {
  id: 'solo-renewal',
  plan: 'solo',
  period: soloPeriod,
};
const subscription: PaddleSubscription = {
  id: 'subscription',
  customerId: 'customer',
  status: 'active',
  plan: 'solo',
  period: teamPeriod,
  cancellationAt: null,
};

test('provider item replacement preserves paid Team until the completed Solo renewal', () => {
  assert.deepEqual(projectPaddlePlan(subscription, checkout, [], now), {
    plan: 'team',
    payment: checkout,
    accessUntil: teamPeriod.endsAt,
    renewalFailure: null,
  });
  const ongoing = { ...subscription, period: soloPeriod };
  assert.deepEqual(
    projectPaddlePlan(ongoing, checkout, [checkout, renewal], now),
    {
      plan: 'solo',
      payment: renewal,
      accessUntil: soloPeriod.endsAt,
      renewalFailure: null,
    },
  );
  assert.equal(
    projectPaddlePlan(
      ongoing,
      checkout,
      [renewal],
      new Date('2026-11-29T21:57:39Z'),
    ).plan,
    'team',
  );
});

test('no valid payment or terminal subscription gives Free, regardless of paid event order', () => {
  assert.equal(projectPaddlePlan(subscription, null, [], now).plan, 'free');
  assert.equal(
    projectPaddlePlan(
      { ...subscription, plan: undefined },
      null,
      [renewal],
      now,
    ).plan,
    'free',
  );
  assert.equal(
    projectPaddlePlan(
      { ...subscription, status: 'canceled' },
      checkout,
      [renewal],
      now,
    ).plan,
    'free',
  );
  const cancellationAt = new Date('2026-11-29T21:58:11Z');
  assert.equal(
    projectPaddlePlan({ ...subscription, cancellationAt }, checkout, [], now)
      .accessUntil,
    cancellationAt,
  );
  assert.equal(
    projectPaddlePlan(
      { ...subscription, cancellationAt },
      checkout,
      [],
      cancellationAt,
    ).plan,
    'free',
  );
});

test('verified renewal failure retains the last paid plan for seven days without resetting on retries', () => {
  const failedAt = new Date(+teamPeriod.endsAt + 1000);
  const deadline = new Date(+failedAt + 7 * 24 * 60 * 60_000);
  const retryAt = new Date(+failedAt + 86_400_000);
  const period = {
    startsAt: teamPeriod.endsAt,
    endsAt: new Date(+teamPeriod.endsAt + 31 * 86_400_000),
  };
  const due: PaddleSubscription = {
    ...subscription,
    status: 'past_due',
    period,
  };
  const failure = {
    id: 'failed-renewal',
    failedAt,
    period,
    plan: 'solo' as const,
  };
  const initial = projectPaddlePlan(due, checkout, [], retryAt, {
    recorded: null,
    failures: [failure],
  });
  assert.equal(initial.plan, 'team');
  assert.equal(+requireTestValue(initial.accessUntil), +deadline);
  assert.deepEqual(initial.renewalFailure, { id: failure.id, failedAt });
  const repeated = {
    recorded: initial.renewalFailure,
    failures: [{ ...failure, failedAt: retryAt }],
  };
  assert.equal(
    projectPaddlePlan(due, checkout, [], new Date(+deadline - 1), repeated)
      .plan,
    'team',
  );
  assert.equal(
    projectPaddlePlan(due, checkout, [], deadline, repeated).plan,
    'free',
  );

  assert.equal(
    projectPaddlePlan(due, null, [], retryAt, repeated).plan,
    'free',
  );
  assert.equal(
    projectPaddlePlan(due, checkout, [], retryAt, {
      recorded: null,
      failures: [{ ...failure, period: teamPeriod }],
    }).plan,
    'free',
  );
  const recovered: PaddlePayment = { id: failure.id, plan: 'solo', period };
  const resumed = projectPaddlePlan(
    { ...due, status: 'active' },
    checkout,
    [recovered],
    deadline,
    repeated,
  );
  assert.equal(resumed.plan, 'solo');
  assert.equal(resumed.renewalFailure, null);
  assert.equal(
    projectPaddlePlan(
      { ...due, status: 'canceled' },
      checkout,
      [recovered],
      deadline,
      repeated,
    ).plan,
    'free',
  );
});

test('approved full refunds end only the matching entitlement', () => {
  const current: PaddlePayment = {
    id: 'current-period',
    plan: 'solo',
    period: soloPeriod,
  };
  const earlier: PaddlePayment = {
    id: 'earlier-period',
    plan: 'team',
    period: teamPeriod,
  };
  const laterEnd = new Date('2027-01-29T21:57:40Z');
  const later: PaddlePayment = {
    id: 'later-period',
    plan: 'solo',
    period: { startsAt: soloPeriod.endsAt, endsAt: laterEnd },
  };
  const ongoing = { ...subscription, period: soloPeriod };
  const full = (
    transactionId: string,
    status: PaddleAdjustment['status'],
    type: PaddleAdjustment['type'] = 'full',
  ): PaddleAdjustment => ({ transactionId, action: 'refund', type, status });

  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      full('current-period', 'pending_approval'),
    ]).plan,
    'solo',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      full('current-period', 'rejected'),
    ]).plan,
    'solo',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      full('current-period', 'approved', 'partial'),
    ]).plan,
    'solo',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      { ...full('current-period', 'approved'), action: 'credit' },
    ]).plan,
    'solo',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      full('current-period', 'approved'),
    ]).plan,
    'free',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [current], now, undefined, [
      { ...full('current-period', 'approved'), action: 'chargeback' },
    ]).plan,
    'free',
  );
  assert.equal(
    projectPaddlePlan(ongoing, current, [earlier, current], now, undefined, [
      full('earlier-period', 'approved'),
    ]).payment?.id,
    'current-period',
  );
  assert.equal(
    projectPaddlePlan(ongoing, earlier, [current], now, undefined, [
      full('earlier-period', 'approved'),
    ]).plan,
    'solo',
  );
  const future = { ...ongoing, period: later.period };
  assert.equal(
    projectPaddlePlan(
      future,
      current,
      [later],
      later.period.startsAt,
      undefined,
      [full('current-period', 'approved')],
    ).payment?.id,
    'later-period',
  );
  const revoked = new Set(['current-period']);
  assert.equal(
    refundCancellationMode(ongoing, current, [], revoked, now),
    'immediately',
  );
  assert.equal(
    refundCancellationMode(ongoing, current, [later], revoked, now),
    null,
  );
  assert.equal(
    refundCancellationMode(
      ongoing,
      current,
      [earlier],
      new Set(['earlier-period']),
      now,
    ),
    null,
  );
  assert.equal(
    refundCancellationMode(ongoing, current, [earlier], revoked, now),
    'next_billing_period',
  );
  assert.equal(
    refundCancellationMode(
      { ...ongoing, cancellationAt: soloPeriod.endsAt },
      current,
      [earlier],
      revoked,
      now,
    ),
    null,
  );
});
