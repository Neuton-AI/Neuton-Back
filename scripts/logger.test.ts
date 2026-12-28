import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('message-first and meta-first call shapes produce the same line', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'debug');

  log.info('hello', { a: 1 });
  log.info({ a: 1 }, 'hello');

  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    level: 'info',
    message: 'hello',
    meta: { a: 1 },
  });
  assert.deepEqual(lines[1], lines[0]);
});

test('an Error first argument lands under err and its message becomes the line message', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, {}, 'debug');
  const err = new Error('boom');

  log.error(err, { traceId: 't1' });
  assert.equal(lines[0]?.message, 'boom');
  assert.equal(lines.at(0)?.meta.err, err);
  assert.equal(lines.at(0)?.meta.traceId, 't1');

  log.error({ err }, 'custom message');
  assert.equal(lines[1]?.message, 'custom message');
  assert.equal(lines.at(1)?.meta.err, err);
});

test('child context merges over the parent and call meta wins over both', () => {
  const { transport, lines } = capture();
  const log = new LoggerImpl(transport, { service: 'api' }, 'debug');
  const child = log.child({ traceId: 't1', service: 'overridden' });

  child.warn('m', { traceId: 'from-call' });

  assert.deepEqual(lines[0]?.meta, {
    service: 'overridden',
    traceId: 'from-call',
  });
});

test('dynamic context is re-evaluated on every write', () => {
  const { transport, lines } = capture();
  const context: { userId?: string } = {};
  const log = new LoggerImpl(transport, { base: true }, 'debug').withDynamic(
    () => ({ userId: context.userId }),
  );

  log.info('before auth');
  assert.equal(lines[0]?.meta.base, true);
  assert.equal(lines.at(0)?.meta.userId, undefined);

  context.userId = 'user-1';
  log.info('after auth');
  assert.equal(lines[1]?.meta.userId, 'user-1');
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

test('the logging facade retains call shapes and level controls', () => {
  const { transport, lines } = capture();
  const adapter = new LoggerImpl(transport, {}, 'debug');

  adapter.info('m', { a: 1 });
  assert.deepEqual(lines[0], { level: 'info', message: 'm', meta: { a: 1 } });

  assert.equal(adapter.level, 'debug');

  adapter.level = null;
  adapter.error('dropped');
  assert.equal(lines.length, 1);
  assert.equal(adapter.level, null);

  adapter.level = 'debug';
  adapter.debug('debug resumed');
  assert.equal(lines[1]?.level, 'debug');

  assert.equal(lines.length, 2);
});

test('adapter children inherit bindings into every line', () => {
  const { transport, lines } = capture();
  const adapter = new LoggerImpl(transport, {}, 'debug');

  adapter.child({ reqId: 'req-1' }).info('m');

  assert.equal(lines[0]?.meta.reqId, 'req-1');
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
