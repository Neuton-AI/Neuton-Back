import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../src/lib/logger/events.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import { enrichReciptItems } from '../src/lib/supermarket/product-search.js';
import {
  createScrapySearch,
  ScrapyApiError,
} from '../src/lib/supermarket/scrapy-api.js';
import { resetDependencyMetricsForTest } from '../src/telemetry/dependency.js';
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

test('concurrent empty match and timeout attach distinct outcomes and hide private content', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const recordedEvents: Record<string, unknown>[] = [];
  const metricRecords: Record<string, unknown>[] = [];
  const customLogger = new LoggerImpl(
    {
      write: (
        _level: unknown,
        _message: unknown,
        meta: Record<string, unknown>,
      ) => {
        recordedEvents.push(meta);
      },
    },
    {},
    'debug',
    'api',
  );
  resetDependencyMetricsForTest({
    record(input) {
      metricRecords.push({ ...input });
    },
  });
  t.after(() => {
    resetDependencyMetricsForTest(undefined);
  });

  const forwardEvent = customLogger.event.bind(customLogger);
  t.mock.method(
    LoggerImpl.prototype,
    'event',
    (payload: TelemetryEventInput, trusted?: TrustedContext) => {
      forwardEvent(payload, trusted);
    },
  );

  const secretDescription = 'PRIVATE_DESCRIPTION_CANARY_4441';

  let calls = 0;
  const search = createScrapySearch({
    ...config,
    timeoutMs: 50,
    fetch: async (_url, init) => {
      calls++;
      if (calls === 1) return Response.json([]);
      return new Promise<Response>((_resolve, reject) => {
        requireTestValue(init.signal).addEventListener(
          'abort',
          () => {
            const signal = requireTestValue(init.signal);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(
                    typeof signal.reason === 'string'
                      ? signal.reason
                      : 'aborted',
                  ),
            );
          },
          { once: true },
        );
      });
    },
  });

  const emptyPromise = search(secretDescription);
  const timeoutPromise = search('milk');
  t.mock.timers.tick(50);
  const [emptyResult, timeoutResult] = await Promise.allSettled([
    emptyPromise,
    timeoutPromise,
  ]);

  assert.equal(emptyResult.status, 'fulfilled');
  assert.deepEqual(emptyResult.value, []);
  assert.equal(timeoutResult.status, 'rejected');
  assert.equal(calls, 2);

  const depEvents = recordedEvents.filter(
    (entry) => entry.event === 'dependency_call_completed',
  );
  assert.equal(depEvents.length, 2);

  const emptyEvent = depEvents.find(
    (entry) => entry.outcome === 'success' && entry.reason === 'none',
  );
  const timeoutEvent = depEvents.find(
    (entry) => entry.outcome === 'failure' && entry.reason === 'timeout',
  );
  assert.ok(emptyEvent, 'missing empty match event');
  assert.ok(timeoutEvent, 'missing timeout event');
  assert.equal(emptyEvent.attempt, 1);
  assert.equal(timeoutEvent.attempt, 1);
  assert.equal(emptyEvent.dependency, 'product_enrichment');
  assert.equal(emptyEvent.provider, 'scrapy');
  assert.equal(emptyEvent.operation, 'catalog.lookup');
  assert.equal(timeoutEvent.dependency, 'product_enrichment');
  assert.equal(timeoutEvent.provider, 'scrapy');
  assert.equal(timeoutEvent.operation, 'catalog.lookup');

  assert.ok(metricRecords.length >= 2);

  const serialized = JSON.stringify(recordedEvents);
  assert.ok(!serialized.includes(secretDescription));
  assert.ok(!serialized.includes('/v1/search'));
});

test('degraded enrichment records a degraded outcome per item', async (t) => {
  const recordedEvents: Record<string, unknown>[] = [];
  const customLogger = new LoggerImpl(
    {
      write: (
        _level: unknown,
        _message: unknown,
        meta: Record<string, unknown>,
      ) => {
        recordedEvents.push(meta);
      },
    },
    {},
    'debug',
    'api',
  );
  const forwardEvent = customLogger.event.bind(customLogger);
  t.mock.method(
    LoggerImpl.prototype,
    'event',
    (payload: TelemetryEventInput, trusted?: TrustedContext) => {
      forwardEvent(payload, trusted);
    },
  );

  const emptySearch = () => Promise.resolve([]);
  const extraction = {
    merchantName: null,
    receiptDate: null,
    totalAmount: null,
    taxAmount: null,
    currency: null,
    items: [
      {
        rawName: 'Secret item description',
        rawMaterialName: 'material',
        rawSku: null,
        quantity: null,
        rawSrcUnit: null,
        srcUnit: null,
        srcUnitAmount: null,
        baseUnit: null,
        baseUnitAmount: null,
        unitPrice: null,
        totalPrice: null,
        confidence: null,
        isSkuEnriched: false,
      },
    ],
  };

  const result = await enrichReciptItems(extraction, emptySearch);
  const [first] = result;
  assert.ok(first);
  assert.equal(first.itemEnrichment.length, 0);
  assert.equal(first.item.isSkuEnriched, false);

  const depEvents = recordedEvents.filter(
    (entry) => entry.event === 'dependency_call_completed',
  );
  assert.ok(
    depEvents.some(
      (entry) => entry.outcome === 'degraded' && entry.reason === 'none',
    ),
    'missing degraded event',
  );

  const serialized = JSON.stringify(recordedEvents);
  assert.ok(!serialized.includes('Secret item description'));
});
