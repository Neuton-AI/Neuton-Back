import assert from 'node:assert/strict';
import test from 'node:test';
import { matchUpgradeTransaction } from '../src/modules/billing/paddleUpgradeApi.js';

const solo = 'pri_00000000000000000000000001';
const team = 'pri_00000000000000000000000002';
const customerId = 'ctm_00000000000000000000000001';
const subscriptionId = 'sub_00000000000000000000000001';
const id = 'txn_00000000000000000000000001';
const reference = 'ec567d5f-ea52-4302-bb39-64759e71ed11';
const starts = '2026-11-01T00:00:00.000Z';
const ends = '2026-12-01T00:00:00.000Z';
const scope = {
  reference,
  customerId,
  subscriptionId,
  solo,
  team,
  period: { startsAt: new Date(starts), endsAt: new Date(ends) },
};
const upgrade = {
  id,
  customer_id: customerId,
  subscription_id: subscriptionId,
  status: 'completed',
  origin: 'subscription_update',
  custom_data: { neuton_upgrade: reference },
  currency_code: 'USD',
  billing_period: { starts_at: starts, ends_at: ends },
  items: [
    { price: { id: team }, quantity: 1 },
    { price: { id: solo }, quantity: -1 },
  ],
};

test('matches only the exact Paddle prorated update for this customer, subscription and period', () => {
  assert.deepEqual(matchUpgradeTransaction(upgrade, scope), {
    id,
    status: 'completed',
  });
  assert.deepEqual(
    matchUpgradeTransaction({ ...upgrade, status: 'billed' }, scope),
    { id, status: 'billed' },
  );
  assert.deepEqual(
    matchUpgradeTransaction({ ...upgrade, status: 'canceled' }, scope),
    { id, status: 'canceled' },
  );
  for (const changed of [
    { custom_data: { neuton_upgrade: 'other' } },
    { origin: 'subscription_recurring' },
    { customer_id: 'ctm_00000000000000000000000002' },
    { subscription_id: 'sub_00000000000000000000000002' },
    { billing_period: { starts_at: starts, ends_at: '2026-12-01T01:00:00Z' } },
    { items: [{ price: { id: team }, quantity: 1 }] },
  ]) {
    assert.equal(
      matchUpgradeTransaction({ ...upgrade, ...changed }, scope),
      undefined,
    );
  }
});
