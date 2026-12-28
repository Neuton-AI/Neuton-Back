import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createScrapySearch,
  ScrapyApiError,
} from '../src/lib/supermarket/scrapy-api.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { requireTestValue } from './support/requireTestValue.js';

const product = {
  countryCode: 'IL',
  chainId: 'rami-levy',
  itemCode: '00123',
  itemName: 'Milk',
  manufactureName: null,
  itemPrice: '6.0000',
  quantity: '1',
  unitQty: 'l',
  score: 9500,
};

const config = {
  baseUrl: 'http://localhost:3000',
  apiKey: 'synthetic-scrapy-key',
  country: 'iL',
};

test('search sends authentication and canonical country, preserving camelCase rows and API order', async () => {
  const urls: URL[] = [];
  const search = createScrapySearch({
    ...config,
    fetch: (url, init) =>
      asyncTestResult(() => {
        urls.push(new URL(String(url)));
        assert.equal(
          new Headers(init.headers).get('authorization'),
          'Bearer synthetic-scrapy-key',
        );
        assert.equal(init.redirect, 'error');
        return Response.json([
          product,
          { ...product, itemCode: '00456', score: 1 },
        ]);
      }),
  });
  const rows = await search('  חלב & milk  ', 'name', '  Whole milk  ');
  assert.deepEqual(rows, [
    product,
    { ...product, itemCode: '00456', score: 1 },
  ]);
  await search('00123', 'sku', 'ignored');
  await search('Milk', 'name', ' Milk ');
  await search('Oat milk', 'name', ' ');
  assert.equal(urls[0]?.pathname, '/v1/search');
  assert.equal(urls.at(0)?.searchParams.get('q'), 'חלב & milk');
  assert.equal(urls.at(0)?.searchParams.get('queryType'), 'name');
  assert.equal(urls[1]?.searchParams.get('q'), '00123');
  assert.equal(urls.at(1)?.searchParams.get('queryType'), 'sku');
  assert.equal(urls.at(0)?.searchParams.get('alternativeQuery'), 'Whole milk');
  assert.ok(
    urls.slice(1).every((url) => !url.searchParams.has('alternativeQuery')),
  );
  for (const url of urls) {
    assert.deepEqual(url.searchParams.getAll('country'), ['IL']);
    assert.equal(url.searchParams.has('limitPerChain'), false);
  }
});

test('empty input avoids HTTP and successful empty searches remain empty', async () => {
  let requests = 0;
  const search = createScrapySearch({
    ...config,
    fetch: () =>
      asyncTestResult(() => {
        requests++;
        return Response.json([]);
      }),
  });
  assert.deepEqual(await search(' '), []);
  assert.equal(requests, 0);
  assert.deepEqual(await search('missing'), []);
  assert.equal(requests, 1);
});

test('nullable raw columns are retained while malformed responses fail explicitly', async () => {
  for (const body of [
    [
      {
        ...product,
        itemName: null,
        itemPrice: null,
        quantity: null,
        unitQty: null,
      },
    ],
    [product],
    { items: [product] },
    [{ ...product, score: '9500' }],
    [{ ...product, itemCode: 123 }],
    [{ ...product, itemPrice: 6 }],
  ]) {
    const search = createScrapySearch({
      ...config,
      fetch: () => asyncTestResult(() => Response.json(body)),
    });
    if (
      Array.isArray(body) &&
      (body[0] === product || body[0]?.itemName === null)
    ) {
      assert.deepEqual(await search('Milk'), body);
    } else
      await assert.rejects(search('Milk'), { code: 'SUPERMARKET_UNAVAILABLE' });
  }
});

test('a missing or foreign row market rejects the whole response', async () => {
  for (const countryCode of [undefined, 'ES', 'il']) {
    const search = createScrapySearch({
      ...config,
      fetch: () =>
        asyncTestResult(() =>
          Response.json([product, { ...product, countryCode }]),
        ),
    });
    await assert.rejects(search('Milk'), {
      reason: 'response',
      code: 'SUPERMARKET_UNAVAILABLE',
    });
  }
});

test('HTTP failures preserve diagnostics without masquerading as zero matches or retrying', async () => {
  for (const status of [400, 401, 429, 503]) {
    let requests = 0;
    const search = createScrapySearch({
      ...config,
      fetch: () =>
        asyncTestResult(() => {
          requests++;
          return Response.json(
            {
              error: {
                code: status === 400 ? 'UNSUPPORTED_COUNTRY' : 'UPSTREAM_ERROR',
                message: 'untrusted',
              },
            },
            {
              status,
              headers: { 'retry-after': '7', 'x-request-id': 'request-123' },
            },
          );
        }),
    });
    await assert.rejects(search('Milk'), (error: unknown) => {
      assert.ok(error instanceof ScrapyApiError);
      assert.equal(error.statusCode, 503);
      assert.equal(error.upstreamStatus, status);
      assert.equal(error.retryAfterSeconds, 7);
      assert.equal(error.requestId, 'request-123');
      assert.equal(
        error.upstreamCode,
        status === 400 ? 'UNSUPPORTED_COUNTRY' : undefined,
      );
      assert.equal(error.message.includes('untrusted'), false);
      return true;
    });
    assert.equal(requests, 1);
  }
});

test('timeouts bound both response headers and stalled bodies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stallBody of [false, true]) {
    const search = createScrapySearch({
      ...config,
      timeoutMs: 50,
      fetch: async (_url, init) => {
        if (stallBody)
          return new Response(
            new ReadableStream({
              start(controller) {
                requireTestValue(init.signal).addEventListener(
                  'abort',
                  () => {
                    controller.error(requireTestValue(init.signal).reason);
                  },
                  { once: true },
                );
              },
            }),
          );
        return new Promise<Response>((_resolve, reject) => {
          requireTestValue(init.signal).addEventListener(
            'abort',
            () => {
              const signal = requireTestValue(init.signal);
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
    });
    const rejected = assert.rejects(search('Milk'), {
      reason: 'timeout',
      statusCode: 503,
    });
    // Let the response body reader attach before advancing the clock.
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(50);
    await rejected;
  }
});

test('transport failures and invalid JSON are errors, and oversized queries never reach HTTP', async () => {
  for (const [fetch, reason] of [
    [
      () =>
        asyncTestResult(() => {
          throw new Error('connection refused');
        }),
      'network',
    ],
    [() => asyncTestResult(() => new Response('{broken')), 'response'],
  ] as const) {
    const search = createScrapySearch({ ...config, fetch });
    await assert.rejects(search('Milk'), { reason, statusCode: 503 });
    await assert.rejects(search('x'.repeat(201)), { statusCode: 400 });
    await assert.rejects(search('Milk', 'name', 'x'.repeat(201)), {
      statusCode: 400,
    });
  }
});
