import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

process.env.GEMINI_MODELS = 'boundary-first,boundary-fallback';
process.env.EXTRACTION_TIMEOUT_MS = '250';
const { extractReceipt, extractRecipe } = await import('../src/lib/gemini.js');
const { LoggerImpl } = await import('../src/lib/logger/index.js');
const document = { mimeType: 'image/png', data: 'dGVzdA==' };

function provider(t: TestContext, payloads: unknown[]) {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () =>
    asyncTestResult(() => {
      assert.ok(calls < payloads.length, 'unexpected model attempt');
      const text = JSON.stringify(payloads[calls++]);
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
        {
          headers: { 'content-type': 'application/json' },
        },
      );
    }),
  );
  return () => calls;
}

for (const invalid of [
  null,
  {},
  { items: null },
  { items: {} },
  { items: [null] },
  { items: ['milk'] },
]) {
  test(`receipt falls back after invalid structure ${JSON.stringify(invalid)}`, async (t) => {
    const calls = provider(t, [
      invalid,
      { merchantName: 'Fallback', items: [] },
    ]);
    assert.equal((await extractReceipt(document))?.merchantName, 'Fallback');
    assert.equal(calls(), 2);
  });
}

test('receipt divides normalized currency values and never returns non-finite prices', async (t) => {
  provider(t, [
    {
      items: [
        {
          rawName: '<b>Milk</b>',
          quantity: '2',
          totalPrice: '₪12.90',
          baseUnit: 'ml',
        },
        { quantity: 0, totalPrice: 10, baseUnit: 'invented-unit' },
        { quantity: null, totalPrice: 10 },
        { quantity: 1e-308, totalPrice: 1e308 },
        { quantity: 2, totalPrice: 0 },
      ],
    },
  ]);
  const receipt = await extractReceipt(document);
  assert.ok(receipt);
  assert.equal(receipt.items[0]?.rawName, 'Milk');
  assert.equal(receipt.items.at(0)?.unitPrice, 6.45);
  assert.equal(receipt.items.at(0)?.baseUnit, 'ml');
  assert.equal(receipt.items[1]?.baseUnit, null);
  assert.deepEqual(
    receipt.items.map((item) => item.unitPrice),
    [6.45, null, null, null, 0],
  );
  assert.equal(receipt.items[2]?.baseUnit, null);
});

for (const invalid of [
  null,
  [],
  { ingredients: {} },
  { ingredients: [null] },
]) {
  test(`recipe falls back after invalid structure ${JSON.stringify(invalid)}`, async (t) => {
    const calls = provider(t, [invalid, { name: 'Bread', ingredients: [] }]);
    const result = await extractRecipe(document);
    assert.ok(result);
    assert.equal(calls(), 2);
  });
}

test('exhausted structurally invalid model responses reject the extraction', async (t) => {
  const calls = provider(t, [{}, { items: [null] }]);
  await assert.rejects(extractReceipt(document));
  assert.equal(calls(), 2);
});

test('receipt timeout aborts the primary fetch without trying the fallback', async (t) => {
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_input: unknown, init?: RequestInit) => {
      assert.ok(init?.signal);
      const signal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const reason: unknown = signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new Error(typeof reason === 'string' ? reason : 'aborted'),
            );
          },
          {
            once: true,
          },
        );
      });
    },
  );
  await assert.rejects(extractReceipt(document), {
    name: 'ExtractionTimeoutError',
    message: /250ms/,
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test('recipe times out during a model fallback within the same extraction budget', async (t) => {
  let calls = 0;
  let timeoutError: unknown;
  t.mock.method(
    globalThis,
    'fetch',
    async (_input: unknown, init?: RequestInit) => {
      calls++;
      if (calls === 1)
        return new Response('{"candidates":[]}', { status: 200 });
      assert.ok(init?.signal);
      const signal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            timeoutError = signal.reason;
            const reason: unknown = signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new Error(typeof reason === 'string' ? reason : 'aborted'),
            );
          },
          { once: true },
        );
      });
    },
  );
  await assert.rejects(extractRecipe(document), {
    name: 'ExtractionTimeoutError',
  });
  assert.equal(calls, 2);
  assert.ok(timeoutError);
});

test('recipe preserves tolerant scalar normalization and optional collections', async (t) => {
  provider(t, [
    {
      name: '<b>Bread</b>',
      prepTimeMinutes: '30',
      ingredients: [{ quantity: '2', estimatedEquivalents: { g: '200' } }],
    },
    {},
  ]);
  const recipe = await extractRecipe(document);
  assert.equal(recipe?.name, 'Bread');
  assert.ok(recipe);
  assert.equal(recipe.prepTimeMinutes, 30);
  assert.equal(recipe.ingredients.at(0)?.extractedName, 'Unknown ingredient');
  assert.deepEqual(recipe.ingredients.at(0)?.estimatedEquivalents, { g: 200 });
  assert.deepEqual(recipe.steps, []);
  assert.deepEqual((await extractRecipe(document))?.ingredients, []);
});

test('extraction logs changed numeric text and returns quantities in the standard numeric field', async (t) => {
  const logs = t.mock.method(LoggerImpl.prototype, 'info', () => undefined);
  provider(t, [
    {
      items: [
        { quantity: '1/2', totalPrice: '12,90' },
        { quantity: '1,234' },
        { quantity: '0.5' },
      ],
    },
    {
      name: 'Bread',
      ingredients: [{ quantity: 0.25, estimatedEquivalents: { g: '12.90' } }],
    },
  ]);
  const receipt = await extractReceipt(document, { jobId: 'receipt-job' });
  const recipe = await extractRecipe(document, { jobId: 'recipe-job' });
  assert.ok(receipt);
  assert.equal(receipt.items[0]?.quantity, 0.5);
  assert.equal(receipt.items.at(1)?.quantity, null);
  assert.equal(receipt.items.at(2)?.quantity, 0.5);
  assert.equal(recipe?.ingredients[0]?.quantity, 0.25);
  assert.deepEqual(
    logs.mock.calls
      .map(({ arguments: [meta] }): unknown => meta)
      .filter(
        (meta) =>
          typeof meta === 'object' &&
          meta !== null &&
          'event' in meta &&
          meta.event === 'extraction_number_normalized',
      ),
    [
      {
        event: 'extraction_number_normalized',
        field: 'items[0].quantity',
        before: '1/2',
        after: 0.5,
      },
      {
        event: 'extraction_number_normalized',
        field: 'items[0].totalPrice',
        before: '12,90',
        after: 12.9,
      },
      {
        event: 'extraction_number_normalized',
        field: 'ingredients[0].estimatedEquivalents.g',
        before: '12.90',
        after: 12.9,
      },
    ],
  );
});

test('a recipe with no usable numeric quantity cannot silently become one unit', async (t) => {
  const ingredient = { quantity: '1,234', estimatedEquivalents: { g: 100 } };
  const calls = provider(t, [
    { ingredients: [ingredient] },
    { ingredients: [ingredient] },
  ]);
  await assert.rejects(extractRecipe(document), /without a numeric quantity/);
  assert.equal(calls(), 2);
});
