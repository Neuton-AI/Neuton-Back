import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type {
  TelemetryEventInput,
  TrustedContext,
} from '../src/lib/logger/events.js';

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

test('extraction telemetry normalizes Google and OpenAI responses, tokens, faults and omits private content', async (t) => {
  const {
    extractMeasuredTokens,
    observeDependencyCall,
    resetDependencyMetricsForTest,
  } = await import('../src/telemetry/dependency.js');

  const recordedEvents: Record<string, unknown>[] = [];
  const metricRecords: Record<string, unknown>[] = [];
  const customLogger = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        recordedEvents.push(meta);
      },
    },
    {},
    'debug',
    'worker',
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

  const secretPrompt = 'PRIVATE_PROMPT_CANARY_991';
  const secretOutput = 'PRIVATE_MERCHANT_CANARY_882';
  const secretError = 'PRIVATE_UPSTREAM_KEY_773';
  const uploadId = '11111111-1111-4111-8111-111111111111';
  const shopId = '22222222-2222-4222-8222-222222222222';

  let callIndex = 0;
  t.mock.method(globalThis, 'fetch', () =>
    asyncTestResult(() => {
      callIndex++;
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({
            error: { code: 429, message: `Quota hit ${secretError}` },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      merchantName: secretOutput,
                      items: [],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );

  const result = await extractReceipt(
    {
      mimeType: 'text/plain',
      data: Buffer.from(secretPrompt).toString('base64'),
    },
    { uploadId, shopId, jobId: 'lease-bearing-job-id-canary' },
  );
  assert.equal(result?.merchantName, secretOutput);

  assert.equal(recordedEvents.length, 2);
  const [firstAttempt, secondAttempt] = recordedEvents;
  assert.ok(firstAttempt && secondAttempt);
  assert.equal(firstAttempt.service, 'neuton-worker');
  assert.equal(firstAttempt.dependency, 'document_extraction');
  assert.equal(firstAttempt.provider, 'google');
  assert.equal(firstAttempt.operation, 'receipt.extract');
  assert.equal(firstAttempt.outcome, 'rejected');
  assert.equal(firstAttempt.reason, 'rate_limited');
  assert.equal(firstAttempt.attempt, 1);
  assert.equal(firstAttempt.fallback, false);
  assert.equal(firstAttempt.retryable, true);
  assert.equal(firstAttempt.inputTokens, undefined);
  assert.equal(firstAttempt.outputTokens, undefined);

  assert.equal(secondAttempt.service, 'neuton-worker');
  assert.equal(secondAttempt.dependency, 'document_extraction');
  assert.equal(secondAttempt.provider, 'google');
  assert.equal(secondAttempt.operation, 'receipt.extract');
  assert.equal(secondAttempt.outcome, 'success');
  assert.equal(secondAttempt.reason, 'none');
  assert.equal(secondAttempt.attempt, 2);
  assert.equal(secondAttempt.fallback, true);
  assert.equal(secondAttempt.inputTokens, 120);
  assert.equal(secondAttempt.outputTokens, 45);
  assert.equal(secondAttempt.uploadId, uploadId);
  assert.equal(secondAttempt.shopId, shopId);

  const scenarios: {
    label: string;
    error: Error & { status?: number; code?: string };
    expectedOutcome: string;
    expectedReason: string;
  }[] = [
    {
      label: 'credentials',
      error: Object.assign(new Error(`bad key ${secretError}`), {
        status: 401,
      }),
      expectedOutcome: 'rejected',
      expectedReason: 'credentials_rejected',
    },
    {
      label: 'credit',
      error: Object.assign(new Error(`billing ${secretError}`), {
        status: 402,
      }),
      expectedOutcome: 'rejected',
      expectedReason: 'credit_exhausted',
    },
    {
      label: 'rate',
      error: Object.assign(new Error(`slow down ${secretError}`), {
        status: 429,
      }),
      expectedOutcome: 'rejected',
      expectedReason: 'rate_limited',
    },
    {
      label: 'timeout',
      error: Object.assign(new Error(`timeout ${secretError}`), {
        name: 'TimeoutError',
      }),
      expectedOutcome: 'failure',
      expectedReason: 'timeout',
    },
    {
      label: 'invalid',
      error: new SyntaxError(`bad json ${secretError}`),
      expectedOutcome: 'failure',
      expectedReason: 'invalid_response',
    },
  ];

  for (const scenario of scenarios) {
    const pair: Record<string, unknown>[] = [];
    for (const providerName of ['google', 'openai'] as const) {
      const startIndex = recordedEvents.length;
      await assert.rejects(
        observeDependencyCall(
          {
            dependency: 'document_extraction',
            provider: providerName,
            operation: 'receipt.extract',
            attempt: 1,
            technology: 'generative_ai',
            model: `${providerName}-model-1`,
            logger: customLogger,
          },
          () => Promise.reject(scenario.error),
        ),
      );
      const emitted = recordedEvents[startIndex];
      assert.ok(emitted, `missing event for ${providerName} ${scenario.label}`);
      pair.push(emitted);
    }
    const [googleEvent, openaiEvent] = pair;
    assert.ok(googleEvent && openaiEvent);
    assert.equal(googleEvent.provider, 'google');
    assert.equal(openaiEvent.provider, 'openai');
    assert.equal(googleEvent.dependency, openaiEvent.dependency);
    assert.equal(googleEvent.operation, openaiEvent.operation);
    assert.equal(googleEvent.outcome, scenario.expectedOutcome);
    assert.equal(openaiEvent.outcome, scenario.expectedOutcome);
    assert.equal(googleEvent.reason, scenario.expectedReason);
    assert.equal(openaiEvent.reason, scenario.expectedReason);
    assert.equal(googleEvent.inputTokens, undefined);
    assert.equal(openaiEvent.outputTokens, undefined);
  }

  const openAiStart = recordedEvents.length;
  await observeDependencyCall(
    {
      dependency: 'document_extraction',
      provider: 'openai',
      operation: 'receipt.extract',
      attempt: 1,
      technology: 'generative_ai',
      model: 'gpt-4.1-mini',
      logger: customLogger,
    },
    (setMeta) => {
      setMeta(
        extractMeasuredTokens('openai', {
          usage: { input_tokens: 210, output_tokens: 33 },
        }),
      );
      return Promise.resolve({ ok: true });
    },
  );
  const openAiSuccess = recordedEvents[openAiStart];
  assert.ok(openAiSuccess);
  assert.equal(openAiSuccess.inputTokens, 210);
  assert.equal(openAiSuccess.outputTokens, 33);

  const missingTokensStart = recordedEvents.length;
  await observeDependencyCall(
    {
      dependency: 'document_extraction',
      provider: 'openai',
      operation: 'receipt.extract',
      attempt: 1,
      technology: 'generative_ai',
      logger: customLogger,
    },
    (setMeta) => {
      setMeta(extractMeasuredTokens('openai', { usage: {} }));
      return Promise.resolve({ ok: true });
    },
  );
  const missingTokensEvent = recordedEvents[missingTokensStart];
  assert.ok(missingTokensEvent);
  assert.equal('inputTokens' in missingTokensEvent, false);
  assert.equal('outputTokens' in missingTokensEvent, false);

  assert.ok(metricRecords.length >= 14);

  const serialized = JSON.stringify(recordedEvents);
  for (const forbidden of [
    secretPrompt,
    secretOutput,
    secretError,
    'lease-bearing-job-id-canary',
    '"service":"gemini"',
  ]) {
    assert.ok(!serialized.includes(forbidden), `leaked ${forbidden}`);
  }
});

test('circuit breaker emits distinct transitions only when state changes', async () => {
  const { CircuitBreaker } = await import('../src/lib/circuitBreaker.js');
  const transitions: Record<string, unknown>[] = [];
  const logger = new LoggerImpl(
    {
      write: (_level, _message, meta) => {
        transitions.push(meta);
      },
    },
    {},
    'debug',
    'worker',
  );
  const breaker = new CircuitBreaker(2, 10, {
    dependency: 'document_extraction',
    provider: 'google',
    operation: 'document.extract',
    logger,
  });

  breaker.recordFailure();
  assert.equal(breaker.getState(), 'closed');
  assert.equal(transitions.length, 0);

  breaker.recordFailure();
  assert.equal(breaker.getState(), 'open');
  breaker.forceOpen();
  assert.equal(transitions.length, 1);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(breaker.getState(), 'half-open');
  assert.equal(breaker.getState(), 'half-open');
  assert.equal(transitions.length, 2);

  breaker.recordFailure();
  assert.equal(breaker.getState(), 'open');
  assert.equal(transitions.length, 3);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(breaker.getState(), 'half-open');
  breaker.recordSuccess();
  breaker.recordSuccess();
  assert.equal(breaker.getState(), 'closed');

  assert.deepEqual(
    transitions.map(({ event, fromState, toState, reason, service }) => ({
      event,
      fromState,
      toState,
      reason,
      service,
    })),
    [
      {
        event: 'circuit_breaker_transition',
        fromState: 'closed',
        toState: 'open',
        reason: 'threshold_reached',
        service: 'neuton-worker',
      },
      {
        event: 'circuit_breaker_transition',
        fromState: 'open',
        toState: 'half_open',
        reason: 'timeout',
        service: 'neuton-worker',
      },
      {
        event: 'circuit_breaker_transition',
        fromState: 'half_open',
        toState: 'open',
        reason: 'probe_failed',
        service: 'neuton-worker',
      },
      {
        event: 'circuit_breaker_transition',
        fromState: 'open',
        toState: 'half_open',
        reason: 'timeout',
        service: 'neuton-worker',
      },
      {
        event: 'circuit_breaker_transition',
        fromState: 'half_open',
        toState: 'closed',
        reason: 'probe_succeeded',
        service: 'neuton-worker',
      },
    ],
  );
});
