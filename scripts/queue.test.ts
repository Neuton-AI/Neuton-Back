import './support/testEnv.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { context, SpanKind, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { z } from 'zod';
import {
  DEFAULT_JOB_OPTIONS,
  enqueueMediaJobOn,
  type MediaJobData,
  mediaJobId,
  observeMediaJob,
} from '../src/lib/queue.js';

const exponentialBackoff = z.object({
  type: z.literal('exponential'),
  delay: z.number(),
});

/**
 * BullMQ's built-in `exponential` strategy is `delay * 2 ** (attemptsMade - 1)`
 * with no jitter configured here, so the whole retry schedule is derived from
 * `attempts` + `delay`. `attemptsMade` is 1 for the wait before attempt 2.
 * `scripts/test-upload-flow.ts` re-checks the same budget on a live enqueued job.
 */
function retryDelays(): number[] {
  const attempts = DEFAULT_JOB_OPTIONS.attempts ?? 1;
  const backoff = exponentialBackoff.parse(DEFAULT_JOB_OPTIONS.backoff);
  assert.equal(
    backoff.type,
    'exponential',
    'this schedule only models exponential backoff',
  );
  return Array.from({ length: Math.max(attempts - 1, 0) }, (_, i) =>
    Math.round(2 ** i * backoff.delay),
  );
}

test('queue: a media job is attempted twice, not four times', () => {
  assert.equal(DEFAULT_JOB_OPTIONS.attempts, 2);
});

test('queue: the backoff base is 3s, down from 5s', () => {
  assert.deepEqual(DEFAULT_JOB_OPTIONS.backoff, {
    type: 'exponential',
    delay: 3_000,
  });
});

test('queue: the first retry lands at ~3s rather than ~5s', () => {
  const [firstRetry] = retryDelays();
  assert.equal(firstRetry, 3_000);
});

test('queue: the worst case is one 3s wait, not 5s/10s/20s', () => {
  assert.deepEqual(retryDelays(), [3_000]);
  const totalWait = retryDelays().reduce((sum, ms) => sum + ms, 0);
  assert.equal(totalWait, 3_000);
});

test('queue: neither half of the old 4-attempt / 5s schedule survives', () => {
  assert.notEqual(DEFAULT_JOB_OPTIONS.attempts, 4);
  assert.notEqual(
    exponentialBackoff.parse(DEFAULT_JOB_OPTIONS.backoff).delay,
    5_000,
  );
});

test('queue propagation ignores malformed context and normalizes Redis failures', async () => {
  process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT = '1';
  const { initTelemetry } = await import('../src/telemetry/bootstrap.js');
  const spans = new InMemorySpanExporter();
  const handle = initTelemetry({
    env: { NODE_ENV: 'test', TELEMETRY_TRACE_UNKNOWN_PERCENT: '100' },
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  });
  const tracer = trace.getTracer('queue-test');
  const data = queueTestData();
  try {
    await tracer.startActiveSpan('unrelated', async (parent) => {
      try {
        for (const carrier of [undefined, '00-'.padEnd(55, '0')]) {
          await observeMediaJob(carrier, () => {
            const consumer = trace.getSpanContext(context.active());
            assert.ok(consumer);
            assert.notEqual(consumer.traceId, parent.spanContext().traceId);
            return Promise.resolve();
          });
        }
        for (const host of ['one.redis.invalid', 'two.redis.invalid']) {
          const error = Object.assign(
            new Error(`connect ECONNREFUSED ${host} ${data.quotaLeaseToken}`),
            { code: 'ECONNREFUSED' },
          );
          const fail = () => Promise.reject(error);
          await assert.rejects(
            enqueueMediaJobOn({ getJob: fail, add: fail }, data),
            { code: 'ECONNREFUSED' },
          );
        }
      } finally {
        parent.end();
      }
    });
    const dispatched = spans
      .getFinishedSpans()
      .filter((span) => span.kind === SpanKind.PRODUCER);
    assert.equal(dispatched.length, 2);
    for (const span of dispatched) {
      assert.equal(span.attributes['neuton.dependency'], 'media_queue');
      assert.equal(span.attributes['neuton.provider'], 'redis');
      assert.equal(span.attributes['neuton.reason'], 'dependency_unavailable');
      assert.doesNotMatch(JSON.stringify(span.attributes), /\.redis\.invalid/);
      assert.ok(
        !JSON.stringify(span.attributes).includes(data.quotaLeaseToken),
      );
    }
  } finally {
    await handle.shutdown();
  }
});

function queueTestData(): MediaJobData {
  return {
    uploadId: randomUUID(),
    quotaLeaseToken: randomUUID(),
    shopId: randomUUID(),
    uploadedBy: null,
    kind: 'receipt',
  };
}

const redisUrl = process.env.NEUTON_TEST_REDIS_URL;
test('queue preserves the producer parent through Redis and reuses the lease job', {
  skip: !redisUrl && 'set NEUTON_TEST_REDIS_URL to a disposable Redis instance',
  timeout: 15_000,
}, async () => {
  assert.ok(redisUrl && /^redis:\/\/127\.0\.0\.1:\d+$/.test(redisUrl));
  process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT = '1';
  const { initTelemetry } = await import('../src/telemetry/bootstrap.js');
  const spans = new InMemorySpanExporter();
  const handle = initTelemetry({
    env: { NODE_ENV: 'test', TELEMETRY_TRACE_UNKNOWN_PERCENT: '100' },
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  });
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  const queue = new Queue<MediaJobData>(`queue-context-${randomUUID()}`, {
    connection: redis,
  });
  const data = queueTestData();
  try {
    const tracer = trace.getTracer('queue-test');
    await tracer.startActiveSpan('request', async (span) => {
      try {
        assert.equal(
          (await enqueueMediaJobOn(queue, data)).dispatchOutcome,
          'queued',
        );
        assert.equal(
          (await enqueueMediaJobOn(queue, data)).dispatchOutcome,
          'reused',
        );
      } finally {
        span.end();
      }
    });
    const job = await queue.getJob(
      mediaJobId(data.uploadId, data.quotaLeaseToken),
    );
    assert.ok(job?.data.traceparent);
    const producer = spans
      .getFinishedSpans()
      .find((span) => span.kind === SpanKind.PRODUCER);
    assert.ok(producer);
    await observeMediaJob(job.data.traceparent, () => {
      assert.equal(
        trace.getSpanContext(context.active())?.traceId,
        producer.spanContext().traceId,
      );
      return Promise.resolve();
    });
    const consumer = spans
      .getFinishedSpans()
      .find((span) => span.kind === SpanKind.CONSUMER);
    assert.equal(
      consumer?.parentSpanContext?.spanId,
      producer.spanContext().spanId,
    );
    assert.ok(
      !JSON.stringify(consumer.attributes).includes(data.quotaLeaseToken),
    );
    assert.equal(await queue.getWaitingCount(), 1);
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
    redis.disconnect();
    await handle.shutdown();
  }
});
