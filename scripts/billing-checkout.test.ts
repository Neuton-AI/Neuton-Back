import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCheckoutPurchase } from '../src/modules/billing/paddleCheckoutApi.js';

test('checkout recovery requires the original server reference, customer, price and API transaction', () => {
  const expected = {
    customerId: 'shop-customer',
    priceId: 'solo-price',
    providerReference: 'private-reference',
  };
  const draft = {
    customerId: expected.customerId,
    priceId: expected.priceId,
    origin: 'api',
    reference: expected.providerReference,
    status: 'ready',
  } as const;
  assert.equal(validateCheckoutPurchase(draft, expected), true);
  assert.equal(
    validateCheckoutPurchase({ ...draft, customerId: 'other-shop' }, expected),
    false,
  );
  assert.equal(
    validateCheckoutPurchase({ ...draft, priceId: 'other-price' }, expected),
    false,
  );
  assert.equal(
    validateCheckoutPurchase({ ...draft, origin: 'web' }, expected),
    false,
  );
  assert.equal(
    validateCheckoutPurchase(
      { ...draft, reference: 'client-metadata' },
      expected,
    ),
    false,
  );
});
