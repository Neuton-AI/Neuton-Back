import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOT_CONTEXT, SpanKind, TraceFlags, trace } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SamplingDecision,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { createHttpMetrics } from '../src/telemetry/metrics.js';
import {
  classifyHttpOperation,
  createTelemetrySampler,
  incomingSamplingAttributes,
} from '../src/telemetry/sampling.js';

const traceId = '1234567890abcdef1234567890abcdef';
const spanId = '1234567890abcdef';

test('head sampling classifies routes without exporting paths and does not trust remote flags', () => {
  const sampler = createTelemetrySampler({}, () => 15);
  const decide = (url: string, parent = ROOT_CONTEXT) =>
    sampler.shouldSample(
      parent,
      traceId,
      'request',
      SpanKind.SERVER,
      incomingSamplingAttributes({ url }),
      [],
    ).decision;

  assert.equal(
    classifyHttpOperation('/api/v1/inventory/private-id?q=secret'),
    'crud',
  );
  assert.equal(classifyHttpOperation('/api/v1/uploads-bogus'), 'unknown');
  assert.equal(classifyHttpOperation('/api/v1/sync/events'), 'stream');
  assert.equal(
    decide('/api/v1/uploads/complete'),
    SamplingDecision.RECORD_AND_SAMPLED,
  );
  assert.equal(
    decide('/api/v1/auth/signin'),
    SamplingDecision.RECORD_AND_SAMPLED,
  );
  assert.equal(
    decide('/api/v1/inventory'),
    SamplingDecision.RECORD_AND_SAMPLED,
  );
  assert.equal(decide('/api/v1/sync'), SamplingDecision.NOT_RECORD);
  assert.equal(decide('/health'), SamplingDecision.NOT_RECORD);

  const withParent = (isRemote: boolean, traceFlags: TraceFlags) =>
    trace.setSpanContext(ROOT_CONTEXT, {
      traceId,
      spanId,
      traceFlags,
      isRemote,
    });
  assert.equal(
    decide('/health', withParent(true, TraceFlags.SAMPLED)),
    SamplingDecision.NOT_RECORD,
  );
  assert.equal(
    decide('/health', withParent(false, TraceFlags.SAMPLED)),
    SamplingDecision.RECORD_AND_SAMPLED,
  );
  assert.equal(
    decide('/api/v1/uploads/complete', withParent(false, TraceFlags.NONE)),
    SamplingDecision.NOT_RECORD,
  );
  assert.equal(
    decide('/api/v1/uploads/complete', withParent(true, TraceFlags.NONE)),
    SamplingDecision.RECORD_AND_SAMPLED,
  );
});

test('bounded counters and histograms agree with traces forced on or off', async () => {
  process.env.NEUTON_TELEMETRY_DISABLE_AUTO_INIT = '1';
  const { initTelemetry } = await import('../src/telemetry/bootstrap.js');

  async function measure(percent: string, expectedSpans: number) {
    const metricExporter = new InMemoryMetricExporter(
      AggregationTemporality.CUMULATIVE,
    );
    const reader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 60_000,
    });
    const spans = new InMemorySpanExporter();
    const handle = initTelemetry({
      env: { NODE_ENV: 'test', TELEMETRY_TRACE_CRUD_PERCENT: percent },
      metricReaders: [reader],
      spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    });
    try {
      const record = createHttpMetrics();
      const url = '/api/v1/inventory/synthetic-id?token=synthetic-value';
      const tracer = trace.getTracer('test-http');
      for (const [status, duration] of [
        [200, 75],
        [503, 205],
      ] as const) {
        const span = tracer.startSpan('request', {
          attributes: incomingSamplingAttributes({ url }),
        });
        record(classifyHttpOperation(url), status, duration);
        span.end();
      }
      record('probe', 200, 20);
      record('probe', 200, 1_100);
      record('probe', 503, 20);
      record('stream', 200, 20_000);
      record('stream', undefined, 20_000);
      await reader.forceFlush();
      assert.equal(spans.getFinishedSpans().length, expectedSpans);
      const records = metricExporter
        .getMetrics()
        .flatMap((batch) =>
          batch.scopeMetrics.flatMap((scope) => scope.metrics),
        );
      const counter = records.find(
        (metric) => metric.descriptor.name === 'neuton.http.requests',
      );
      const histogram = records.find(
        (metric) => metric.descriptor.name === 'neuton.http.request.duration',
      );
      assert.equal(counter?.dataPoints.length, 6);
      assert.ok(
        counter.dataPoints.some(
          ({ attributes, value }) =>
            attributes['neuton.outcome'] === 'aborted' && value === 1,
        ),
      );
      assert.equal(histogram?.dataPoints.length, 4);
      assert.ok(
        histogram.dataPoints.some(
          ({ value }) =>
            typeof value === 'object' && 'sum' in value && value.sum === 0.075,
        ),
      );
      assert.doesNotMatch(JSON.stringify(records), /synthetic/);
      return records.map(({ descriptor, dataPoints }) => ({
        name: descriptor.name,
        points: dataPoints.map(({ attributes, value }) => ({
          attributes,
          value,
        })),
      }));
    } finally {
      await handle.shutdown();
    }
  }

  assert.deepEqual(await measure('100', 2), await measure('0', 0));
});
