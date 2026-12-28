import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReceiptExtraction } from '../src/lib/gemini.js';
import {
  enrichReciptItems,
  getScoredEnrichment,
  getValidNameEnrichment,
  searchProductForCountry,
} from '../src/lib/supermarket/product-search.js';
import { priceResult } from './support/priceResult.js';

function receipt(rawSku: string | null = null): ReceiptExtraction {
  return {
    merchantName: null,
    receiptDate: null,
    totalAmount: null,
    taxAmount: null,
    currency: null,
    items: [
      {
        rawSku,
        rawName: 'Receipt milk',
        rawMaterialName: 'Milk',
        isSkuEnriched: false,
        quantity: null,
        rawSrcUnit: null,
        srcUnit: null,
        srcUnitAmount: null,
        baseUnit: null,
        baseUnitAmount: null,
        unitPrice: null,
        totalPrice: null,
        confidence: null,
      },
    ],
  };
}

test('receipt tries exact SKU before names and uses explicit SKU query type', async () => {
  const result = await enrichReciptItems(receipt('00123'), (q, type) =>
    asyncTestResult(() => {
      assert.equal(q, '00123');
      assert.equal(type, 'sku');
      return [priceResult({ itemCode: '00123' })];
    }),
  );
  assert.equal(result[0]?.item.isSkuEnriched, true);
  assert.equal(result.at(0)?.itemEnrichment[0]?.itemCode, '00123');
});

test('exact name match stops fallback; null and partial names do not qualify', async () => {
  const exact = priceResult({ itemName: 'RECEIPT MILK' });
  const result = await enrichReciptItems(receipt(), (q, type) =>
    asyncTestResult(() => {
      assert.equal(q, 'Receipt milk');
      assert.equal(type, 'name');
      return [
        priceResult({ itemName: null }),
        priceResult({ itemName: 'Receipt milk fresh' }),
        exact,
      ];
    }),
  );
  assert.deepEqual(result[0]?.itemEnrichment, [exact]);
  assert.equal(result.at(0)?.item.isSkuEnriched, false);
  assert.deepEqual(
    await getValidNameEnrichment('Milk', () =>
      asyncTestResult(() => [priceResult({ itemName: null })]),
    ),
    [],
  );
});

test('receipt sends one ranked fallback with both phrases and keeps the first five in API order', async (t) => {
  const requests: URL[] = [];
  const ranked = ['z', 'a', 'c', 'd', 'e', 'f'].map((itemCode) =>
    priceResult({ itemCode }),
  );
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) =>
    asyncTestResult(() => {
      requests.push(url);
      assert.equal(
        new Headers(init.headers).get('authorization'),
        'Bearer synthetic-scrapy-key',
      );
      return Response.json(
        url.searchParams.has('alternativeQuery') ? ranked : [],
      );
    }),
  );
  const result = await enrichReciptItems(
    receipt('00123'),
    searchProductForCountry('IL'),
  );
  assert.deepEqual(
    requests.map((url) => Object.fromEntries(url.searchParams)),
    [
      { country: 'IL', queryType: 'sku', q: '00123' },
      { country: 'IL', queryType: 'name', q: 'Receipt milk' },
      {
        country: 'IL',
        queryType: 'name',
        q: 'Receipt milk',
        alternativeQuery: 'Milk',
      },
    ],
  );
  assert.deepEqual(result[0]?.itemEnrichment, ranked.slice(0, 5));
});

test('receipt remains processable when searches fail and can enrich after an exact lookup fails', async () => {
  for (const partialSuccess of [false, true]) {
    const result = await enrichReciptItems(
      receipt('00123'),
      (_q, _type, alternative) =>
        asyncTestResult(() => {
          if (partialSuccess && alternative === 'Milk') return [priceResult()];
          throw new Error('API unavailable');
        }),
    );
    assert.equal(result[0]?.item.isSkuEnriched, false);
    assert.deepEqual(
      result.at(0)?.itemEnrichment,
      partialSuccess ? [priceResult()] : [],
    );
  }
});

test('receipt ranked search promotes a material-only phrase and skips empty input', async () => {
  const search = (q: string, type?: string, alternate?: string) =>
    asyncTestResult(() => {
      assert.equal(q, 'Milk');
      assert.equal(type, 'name');
      assert.equal(alternate, undefined);
      return [priceResult()];
    });
  assert.deepEqual(await getScoredEnrichment(' ', ' Milk ', search), [
    priceResult(),
  ]);
  assert.deepEqual(await getScoredEnrichment('Milk', ' Milk ', search), [
    priceResult(),
  ]);
  assert.deepEqual(
    await getScoredEnrichment('', ' ', () =>
      asyncTestResult(() => assert.fail('Must not search')),
    ),
    [],
  );
});
