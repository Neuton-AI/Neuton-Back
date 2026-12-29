import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TelemetryEventInput } from '../src/lib/logger/events.js';
import {
  createLoggerFactory,
  LoggerImpl,
  resolveTransportKinds,
} from '../src/lib/logger/index.js';
import type { Transport } from '../src/lib/logger/transports/index.js';
import { MultiTransport } from '../src/lib/logger/transports/multi.js';
import type { LogLevel } from '../src/lib/logger/types.js';

interface Line {
  level: LogLevel;
  message: string | undefined;
  meta: Record<string, unknown>;
}

function capture(): { transport: Transport; lines: Line[] } {
  const lines: Line[] = [];
  const transport: Transport = {
    write(level, message, meta) {
      lines.push({ level, message, meta });
    },
  };
  return { transport, lines };
}

const syntheticRequestId = '0410c8ac-0249-4dd1-9253-f079ad82f15c';
const privateMarker = 'synthetic-private-legacy';

test('legacy call shapes keep approved codes and counts and discard arbitrary text', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'debug');
  const meta = {
    event: 'billing_event_failed',
    count: 0,
    errorCode: 'ECONNREFUSED',
    upstreamCode: 'UNAVAILABLE',
    sessionId: syntheticRequestId,
    requestId: syntheticRequestId,
    jobId: 'upload-fake-lease-id',
    payload: privateMarker,
  };

  log.info(privateMarker, meta);
  log.info(meta, privateMarker);

  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1], lines[0]);
  const line = lines[0];
  assert.ok(line);
  assert.equal(line.message, 'billing_event_failed');
  assert.equal(line.meta.count, 0);
  assert.equal(line.meta.errorCode, 'ECONNREFUSED');
  assert.equal(line.meta.upstreamCode, 'UNAVAILABLE');
  for (const key of ['sessionId', 'requestId', 'jobId', 'payload']) {
    assert.equal(Object.hasOwn(line.meta, key), false);
  }
  assert.doesNotMatch(JSON.stringify(lines), /synthetic-private/);
});

test('legacy error arguments emit a bounded classification without running accessors', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'debug');
  let reads = 0;
  const cause = Object.defineProperty(new TypeError(privateMarker), 'cause', {
    get() {
      reads += 1;
      throw new Error(privateMarker);
    },
  });
  const err = new Error(privateMarker, { cause });

  log.error(err, { err: new Error('ignored'), count: 2 });
  log.error({ err, count: 2 }, privateMarker);

  assert.equal(reads, 0);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], lines[1]);
  const line = lines[0];
  assert.ok(line);
  assert.equal(line.message, 'legacy_log');
  assert.equal(line.meta.count, 2);
  assert.equal(line.meta.errorCode, 'INTERNAL_ERROR');
  assert.deepEqual(line.meta.causes, [{ errorType: 'TypeError' }]);
  assert.equal(line.meta.causeTruncationReason, 'unreadable');
  assert.equal(line.meta.rootCauseKnown, false);
  assert.doesNotMatch(JSON.stringify(lines), /synthetic-private|"err":/);
});

test('legacy bindings cannot forge trusted identity or execute hostile accessors or proxies', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(
    transport,
    { requestId: syntheticRequestId },
    'debug',
  );
  let reads = 0;
  const child = log
    .child({
      kind: 'receipt',
      service: privateMarker,
      requestId: syntheticRequestId,
      get attempt() {
        reads += 1;
        throw new Error(privateMarker);
      },
    })
    .withDynamic(() => {
      reads += 1;
      throw new Error(privateMarker);
    });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  child.child(revoked.proxy).warn(revoked.proxy, privateMarker);
  child.warn({
    get count() {
      reads += 1;
      throw new Error(privateMarker);
    },
    kind: revoked.proxy,
    trace_id: privateMarker,
    errorCode: 'SYNTHETIC_PRIVATE_CODE',
  });

  assert.equal(reads, 0);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(line.meta.service, 'neuton-api');
    assert.equal(line.meta.kind, 'receipt');
    assert.equal(line.meta.requestId, undefined);
    assert.equal(line.meta.trace_id, undefined);
    assert.equal(line.meta.attempt, undefined);
    assert.equal(line.meta.errorCode, undefined);
  }
  assert.doesNotMatch(JSON.stringify(lines), /synthetic-private/i);
});

test('typed events validate after context merge and redact diagnostic text again', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'debug');
  const safeEvent = {
    timestamp: '2026-12-29T12:02:10.000Z',
    level: 'error',
    event: 'independent_failure_recorded',
    operation: 'quota.release',
    stage: 'private.stage',
    failureKind: 'compensation',
    outcome: 'failure',
    reason: 'compensation_failed',
    errorCode: 'QUOTA_RELEASE_FAILED',
    errorType: 'PrivateErrorType',
    fingerprint: 'synthetic-private-fingerprint',
    causes: [
      {
        errorType: 'Error',
        errorCode: 'SYNTHETIC_PRIVATE_CODE',
        sqlState: '40001',
      },
      { errorType: 'PrivateErrorType' },
    ],
    stackFrames: [
      { file: 'src/lib/errors.ts', line: 12, functionName: 'PrivateSymbol' },
      { file: 'src/synthetic-private-filename.ts', line: 2 },
    ],
  } satisfies TelemetryEventInput;
  const forged = {
    ...safeEvent,
    schemaVersion: 5,
    service: 'neuton-worker',
    requestId: '10829a2f-87d2-49b0-9e86-e5028afe65c5',
  };
  const trusted = { requestId: syntheticRequestId };
  log.event(forged, trusted);
  const unsafe = { ...safeEvent, sessionId: syntheticRequestId };
  log.event(unsafe, trusted);
  log.event({ ...safeEvent, operation: 'private.operation' }, trusted);
  const contextOverride = { ...trusted, service: 'neuton-worker' };
  log.event(safeEvent, contextOverride);

  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.ok(line);
  assert.equal(line.level, 'error');
  assert.equal(line.meta.schemaVersion, 1);
  assert.equal(line.meta.service, 'neuton-api');
  assert.equal(line.meta.requestId, syntheticRequestId);
  assert.equal(line.meta.errorCode, 'QUOTA_RELEASE_FAILED');
  assert.equal(line.meta.stage, undefined);
  assert.deepEqual(line.meta.causes, [
    { errorType: 'Error', sqlState: '40001' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(line.meta.stackFrames)), [
    { file: 'src/lib/errors.ts', line: 12 },
  ]);
  assert.doesNotMatch(JSON.stringify(line), /Private|10829a2f/i);
});

test('logging and fallback failures do not escape to the application', (t) => {
  const stderr = t.mock.method(console, 'error', () => {
    throw new Error(privateMarker);
  });
  const log = new LoggerImpl(
    {
      write() {
        throw new Error(privateMarker);
      },
    },
    {},
    'debug',
  );

  assert.doesNotThrow(() => {
    log.error(new Error(privateMarker));
  });
  assert.doesNotThrow(() => {
    log.event({
      timestamp: '2026-12-29T12:02:10.000Z',
      level: 'error',
      event: 'process_start_failed',
      reason: 'startup_failed',
    });
  });
  assert.deepEqual(
    stderr.mock.calls.map((call) => call.arguments),
    [['[logger] Log delivery failed'], ['[logger] Log delivery failed']],
  );
});

test('levels filter below the threshold; null silences; setLevel reopens', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'info');

  log.debug('dropped');
  log.info('kept');
  assert.deepEqual(
    lines.map((l) => l.level),
    ['info'],
  );

  log.level = null;
  log.error('dropped by silence');
  assert.equal(lines.length, 1);

  log.level = 'debug';
  log.debug('kept after reopening');
  assert.equal(lines.length, 2);
});

test('resolveTransportKinds always keeps console and adds Loki by environment', () => {
  const cases: Array<
    [
      {
        NODE_ENV: 'development' | 'production' | 'test';
        SEND_LOCAL_LOGS: boolean;
      },
      string[],
    ]
  > = [
    [{ NODE_ENV: 'development', SEND_LOCAL_LOGS: false }, ['pretty']],
    [{ NODE_ENV: 'development', SEND_LOCAL_LOGS: true }, ['pretty', 'loki']],
    [{ NODE_ENV: 'test', SEND_LOCAL_LOGS: false }, ['pretty']],
    [{ NODE_ENV: 'test', SEND_LOCAL_LOGS: true }, ['pretty', 'loki']],
    [{ NODE_ENV: 'production', SEND_LOCAL_LOGS: false }, ['pretty', 'loki']],
    [{ NODE_ENV: 'production', SEND_LOCAL_LOGS: true }, ['pretty', 'loki']],
  ];
  for (const [config, expected] of cases) {
    assert.deepEqual(resolveTransportKinds(config), expected);
  }
});

test('multi transport fans a line out to every sink and isolates failures', async () => {
  const written: string[] = [];
  const flushed: string[] = [];
  const first: Transport = {
    write(_level, message) {
      written.push(`first:${message ?? ''}`);
    },
    flush() {
      return asyncTestResult(() => {
        flushed.push('first');
      });
    },
  };
  const broken: Transport = {
    write() {
      throw new Error('sink down');
    },
    flush() {
      return asyncTestResult(() => {
        flushed.push('broken');
        throw new Error('flush down');
      });
    },
  };
  const last: Transport = {
    write(_level, message) {
      written.push(`last:${message ?? ''}`);
    },
    flush() {
      return asyncTestResult(() => {
        flushed.push('last');
      });
    },
  };
  const multi = new MultiTransport([first, broken, last]);

  assert.throws(() => {
    multi.write('info', 'hello', { a: 1 });
  }, /sink down/);
  assert.deepEqual(written, ['first:hello', 'last:hello']);

  await multi.flush();
  assert.deepEqual(flushed, ['first', 'broken', 'last']);
});

test('the factory caches roots per service and shuts down idempotently', async () => {
  const factory = createLoggerFactory();

  assert.equal(factory.create('api'), factory.create('api'));
  assert.notEqual(factory.create('api'), factory.create('worker'));

  await factory.shutdown();
  await factory.shutdown();
});
