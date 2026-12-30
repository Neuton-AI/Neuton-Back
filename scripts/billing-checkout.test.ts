import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../src/lib/logger/events.js';
import { LoggerImpl } from '../src/lib/logger/index.js';
import {
  createPaddleCheckoutApi,
  validateCheckoutPurchase,
} from '../src/modules/billing/paddleCheckoutApi.js';
import {
  type PaddleEnvironment,
  paddleRequest,
} from '../src/modules/billing/paddleHttp.js';
import { createPaddleReader } from '../src/modules/billing/paddleReader.js';
import {
  createPaddleUpgradeApi,
  upgradePayload,
} from '../src/modules/billing/paddleUpgradeApi.js';
import { resetDependencyMetricsForTest } from '../src/telemetry/dependency.js';
import { asyncTestResult } from './support/asyncTestResult.js';

const customerId = 'ctm_00000000000000000000000018';
const subscriptionId = 'sub_00000000000000000000000018';
const transactionId = 'txn_00000000000000000000000018';
const priceId = 'pri_00000000000000000000000018';

function setupTelemetry(t: TestContext) {
  const events: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        events.push(meta);
      },
    },
    {},
    'debug',
    'worker',
  );
  const forward = logger.event.bind(logger);
  t.mock.method(
    LoggerImpl.prototype,
    'event',
    (payload: TelemetryEventInput, trusted?: TrustedContext) => {
      forward(payload, trusted);
    },
  );
  resetDependencyMetricsForTest({
    record(input) {
      metrics.push({ ...input });
    },
  });
  t.after(() => {
    resetDependencyMetricsForTest(undefined);
  });
  return { events, metrics };
}

function mockFetch(
  t: TestContext,
  handler: (
    url: URL,
    init: RequestInit | undefined,
  ) => Response | Promise<Response>,
) {
  return t.mock.method(
    globalThis,
    'fetch',
    (input: string | URL | Request, init?: RequestInit) => {
      const url =
        input instanceof URL
          ? input
          : new URL(typeof input === 'string' ? input : input.url);
      return asyncTestResult(() => handler(url, init));
    },
  );
}

function sourceSubscription() {
  return {
    id: subscriptionId,
    customer_id: customerId,
    status: 'active',
    collection_mode: 'automatic',
    currency_code: 'USD',
    items: [{ price: { id: priceId }, quantity: 1 }],
    current_billing_period: {
      starts_at: '2026-11-01T00:00:00Z',
      ends_at: '2026-12-01T00:00:00Z',
    },
    scheduled_change: null,
    custom_data: null,
    next_billed_at: null,
  };
}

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

test('checkout telemetry counts every sandbox Paddle attempt once without sensitive content', async (t) => {
  const { events, metrics } = setupTelemetry(t);
  const shopId = 'shop-private-canary';
  const email = 'private-email-canary@example.com';
  const providerReference = 'private-reference-canary';
  let customerReads = 0;
  const requests: string[] = [];
  mockFetch(t, (url, init) => {
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.origin}${url.pathname}`);
    if (url.pathname === '/customers' && method === 'GET') {
      customerReads++;
      if (customerReads === 1) return Response.json({ data: [] });
      return Response.json({
        data: [
          {
            id: customerId,
            email,
            status: 'active',
            custom_data: { neuton_shop: shopId },
          },
        ],
      });
    }
    if (url.pathname === '/customers' && method === 'POST') {
      return Response.json(
        {
          error: {
            code: 'customer_already_exists',
            detail: 'PRIVATE_PROVIDER_CANARY',
          },
        },
        { status: 409 },
      );
    }
    if (url.pathname === '/transactions' && method === 'POST') {
      return Response.json({
        data: {
          id: transactionId,
          customer_id: customerId,
          status: 'ready',
          origin: 'api',
          items: [{ price: { id: priceId }, quantity: 1 }],
          custom_data: { neuton_checkout: providerReference },
        },
      });
    }
    return Response.json(
      {
        error: {
          code: 'unexpected_request',
          detail: 'PRIVATE_PROVIDER_CANARY',
        },
      },
      { status: 500 },
    );
  });
  const api = createPaddleCheckoutApi('sandbox', 'pdl_sdbx_fixture');
  assert.equal(await api.customerForShop(shopId, email), customerId);
  const purchase = await api.createPurchase({
    customerId,
    priceId,
    providerReference,
  });
  assert.equal(purchase.id, transactionId);
  assert.deepEqual(requests, [
    `GET https://sandbox-api.paddle.com/customers`,
    `POST https://sandbox-api.paddle.com/customers`,
    `GET https://sandbox-api.paddle.com/customers`,
    `POST https://sandbox-api.paddle.com/transactions`,
  ]);
  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((event) => ({
      dependency: event.dependency,
      provider: event.provider,
      technology: event.technology,
      operation: event.operation,
      outcome: event.outcome,
      reason: event.reason,
      retryable: event.retryable,
      attempt: event.attempt,
    })),
    [
      {
        dependency: 'subscription_billing',
        provider: 'paddle',
        technology: 'http',
        operation: 'billing.checkout',
        outcome: 'success',
        reason: 'none',
        retryable: undefined,
        attempt: 1,
      },
      {
        dependency: 'subscription_billing',
        provider: 'paddle',
        technology: 'http',
        operation: 'billing.checkout',
        outcome: 'rejected',
        reason: 'conflict',
        retryable: false,
        attempt: 2,
      },
      {
        dependency: 'subscription_billing',
        provider: 'paddle',
        technology: 'http',
        operation: 'billing.checkout',
        outcome: 'success',
        reason: 'none',
        retryable: undefined,
        attempt: 3,
      },
      {
        dependency: 'subscription_billing',
        provider: 'paddle',
        technology: 'http',
        operation: 'billing.checkout',
        outcome: 'success',
        reason: 'none',
        retryable: undefined,
        attempt: 1,
      },
    ],
  );
  assert.equal(metrics.length, 4);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('private-email-canary'), false);
  assert.equal(serialized.includes('private-reference-canary'), false);
  assert.equal(serialized.includes('PRIVATE_PROVIDER_CANARY'), false);
});

test('billing operations follow provider paths and requests use the selected billing mode host', async (t) => {
  const { events, metrics } = setupTelemetry(t);
  const origins: string[] = [];
  mockFetch(t, (url, init) => {
    origins.push(url.origin);
    const method = init?.method ?? 'GET';
    if (
      url.pathname === `/customers/${customerId}/portal-sessions` &&
      method === 'POST'
    ) {
      return Response.json({ data: {} });
    }
    if (
      url.pathname === `/subscriptions/${subscriptionId}/preview` &&
      method === 'PATCH'
    ) {
      const totals = {
        grand_total: '100',
        balance: '100',
        currency_code: 'USD',
      };
      return Response.json({
        data: {
          customer_id: customerId,
          immediate_transaction: { details: { totals } },
          next_transaction: { details: { totals } },
          recurring_transaction_details: { totals },
        },
      });
    }
    if (url.pathname === `/subscriptions/${subscriptionId}`) {
      return Response.json({ data: sourceSubscription() });
    }
    if (url.pathname === '/transactions' && method === 'GET') {
      return Response.json({
        data: [],
        meta: { pagination: { has_more: false } },
      });
    }
    return Response.json(
      { error: { code: 'unexpected_request' } },
      { status: 500 },
    );
  });
  const scope = {
    reference: 'upgrade-reference',
    customerId,
    subscriptionId,
    solo: priceId,
    team: 'pri_00000000000000000000000019',
    period: {
      startsAt: new Date('2026-11-01T00:00:00Z'),
      endsAt: new Date('2026-12-01T00:00:00Z'),
    },
  };
  const payload = upgradePayload(scope, null);
  const upgrade = createPaddleUpgradeApi('live', 'pdl_live_fixture');
  await upgrade.source(subscriptionId);
  await upgrade.preview(scope, payload);
  await upgrade.apply(subscriptionId, payload);
  await upgrade.scheduleSolo(subscriptionId, scope.solo, scope.reference, null);
  assert.equal(await upgrade.findPayment(scope), undefined);
  const portal = paddleRequest('sandbox', 'pdl_sdbx_fixture');
  assert.deepEqual(
    await portal(`/customers/${customerId}/portal-sessions`, 'POST', {
      subscription_ids: [],
    }),
    { data: {} },
  );
  assert.equal(events.length, 6);
  assert.deepEqual(
    events.map((event) => event.operation),
    [
      'billing.read',
      'billing.preview',
      'billing.upgrade',
      'billing.downgrade',
      'billing.reconcile',
      'billing.portal',
    ],
  );
  for (const event of events) {
    assert.equal(event.dependency, 'subscription_billing');
    assert.equal(event.provider, 'paddle');
    assert.equal(event.technology, 'http');
  }
  assert.deepEqual(origins, [
    'https://api.paddle.com',
    'https://api.paddle.com',
    'https://api.paddle.com',
    'https://api.paddle.com',
    'https://api.paddle.com',
    'https://sandbox-api.paddle.com',
  ]);
  assert.equal(metrics.length, 6);
});

test('sandbox and live billing fixtures classify equivalent dependency faults without external calls', async (t) => {
  const { events, metrics } = setupTelemetry(t);
  const origins: string[] = [];
  let step = 0;
  mockFetch(t, (url) => {
    origins.push(url.origin);
    const current = step++;
    if (current % 6 === 0) {
      return Response.json(
        { error: { code: 'bad_key', detail: 'PRIVATE_PROVIDER_CANARY' } },
        { status: 401 },
      );
    }
    if (current % 6 === 1) {
      return Response.json(
        { error: { code: 'too_many', detail: 'PRIVATE_PROVIDER_CANARY' } },
        { status: 429 },
      );
    }
    if (current % 6 === 2) {
      return new Response('PRIVATE_PROVIDER_CANARY', { status: 200 });
    }
    if (current % 6 === 3) {
      return Response.json(
        { error: { code: 'no_credit', detail: 'PRIVATE_PROVIDER_CANARY' } },
        { status: 402 },
      );
    }
    if (current % 6 === 4) {
      return Response.json(
        { error: { code: 'provider_down', detail: 'PRIVATE_PROVIDER_CANARY' } },
        { status: 500 },
      );
    }
    const timeout = new Error('timed out');
    timeout.name = 'TimeoutError';
    throw timeout;
  });
  const environments: PaddleEnvironment[] = ['sandbox', 'live'];
  const summaries: Record<string, unknown>[][] = [];
  for (const environment of environments) {
    const start = events.length;
    const originStart = origins.length;
    const key =
      environment === 'sandbox' ? 'pdl_sdbx_fixture' : 'pdl_live_fixture';
    const api = createPaddleCheckoutApi(environment, key);
    const reader = createPaddleReader(environment, key);
    const request = paddleRequest(environment, key);
    await assert.rejects(reader.getSubscription(subscriptionId));
    await assert.rejects(api.getPurchase(transactionId));
    await assert.rejects(reader.getTransaction(transactionId));
    await assert.rejects(
      request(`/customers/${customerId}/portal-sessions`, 'POST', {
        subscription_ids: [],
      }),
    );
    await assert.rejects(
      request(`/subscriptions/${subscriptionId}/preview`, 'PATCH', {
        items: [],
      }),
    );
    await assert.rejects(
      api.createPurchase({
        customerId,
        priceId,
        providerReference: 'fixture-reference',
      }),
    );
    const expectedOrigin =
      environment === 'sandbox'
        ? 'https://sandbox-api.paddle.com'
        : 'https://api.paddle.com';
    assert.deepEqual(
      origins.slice(originStart),
      Array.from({ length: 6 }, () => expectedOrigin),
    );
    const environmentEvents = events.slice(start);
    assert.equal(environmentEvents.length, 6);
    summaries.push(
      environmentEvents.map((event) => ({
        dependency: event.dependency,
        provider: event.provider,
        technology: event.technology,
        operation: event.operation,
        outcome: event.outcome,
        reason: event.reason,
        retryable: event.retryable,
        attempt: event.attempt,
      })),
    );
  }
  assert.deepEqual(summaries[0], summaries[1]);
  assert.deepEqual(summaries[0], [
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.reconcile',
      outcome: 'rejected',
      reason: 'credentials_rejected',
      retryable: false,
      attempt: 1,
    },
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.checkout',
      outcome: 'rejected',
      reason: 'rate_limited',
      retryable: true,
      attempt: 1,
    },
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.reconcile',
      outcome: 'failure',
      reason: 'invalid_response',
      retryable: true,
      attempt: 1,
    },
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.portal',
      outcome: 'rejected',
      reason: 'credit_exhausted',
      retryable: false,
      attempt: 1,
    },
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.preview',
      outcome: 'failure',
      reason: 'dependency_unavailable',
      retryable: true,
      attempt: 1,
    },
    {
      dependency: 'subscription_billing',
      provider: 'paddle',
      technology: 'http',
      operation: 'billing.checkout',
      outcome: 'failure',
      reason: 'timeout',
      retryable: true,
      attempt: 1,
    },
  ]);
  assert.equal(metrics.length, 12);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('PRIVATE_PROVIDER_CANARY'), false);
});
