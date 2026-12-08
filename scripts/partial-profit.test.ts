import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateOrderTotals } from '../src/lib/pricing.js';
import { readOrderProfit } from '../src/lib/orderProfit.js';

test('partial lines retain revenue and known cost while contributing exactly zero profit', () => {
  const items = [{ quantity: 3, unitCost: 0.3333, unitPrice: 0.33, costComplete: false }];
  assert.deepEqual(calculateOrderTotals({ items, deliveryFee: 4 }), {
    totalAmount: 4.99, totalCost: 1, deliveryFee: 4, netProfit: 0, profitMarginPercent: 0,
  });
});

test('mixed orders keep complete-line profit at its existing calculation precision', () => {
  const items = [
    { quantity: 3, unitCost: 1.2345, unitPrice: 2, costComplete: true },
    { quantity: 3, unitCost: 0.3333, unitPrice: 0.33, costComplete: false },
    { quantity: 2, unitCost: 0, unitPrice: 0, costComplete: false },
  ];
  const totals = calculateOrderTotals({ items, deliveryFee: 1 });
  assert.equal(totals.totalAmount, 7.99);
  assert.equal(totals.totalCost, 4.7);
  assert.equal(totals.netProfit, 2.3);
});

test('complete and unknown legacy costing keep their previous accounting', () => {
  const legacy = calculateOrderTotals({ items: [{ quantity: 3, unitCost: 1.2345, unitPrice: 2 }], deliveryFee: 1 });
  const complete = calculateOrderTotals({ items: [{ quantity: 3, unitCost: 1.2345, unitPrice: 2, costComplete: true }], deliveryFee: 1 });
  assert.deepEqual(complete, legacy);
  assert.equal(complete.netProfit, 2.3);
});

test('fully costed profit uses the production cost rounded for storage', () => {
  const totals = calculateOrderTotals({
    items: [{ quantity: 1, unitCost: 1.005, unitPrice: 2, costComplete: true }],
    deliveryFee: 1,
  });
  assert.equal(totals.totalAmount, 3);
  assert.equal(totals.totalCost, 1.01);
  assert.equal(totals.netProfit, 0.99);
});

test('a frozen zero profit stays exactly zero through decimal header arithmetic', () => {
  const order = { totalAmount: '0.30', deliveryFee: '0.10', totalCost: '0.20', profitSnapshot: '0.00', profitCorrection: '0' };
  assert.equal(readOrderProfit(order), 0);
});
