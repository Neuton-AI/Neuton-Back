import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTransientDatabaseError,
  SessionStoreUnavailableError,
} from '../src/lib/dbErrors.js';
import { getSafeErrorDiagnostics } from '../src/lib/logger/diagnostics.js';
import { failureDiagnosticsSchema } from '../src/lib/logger/events.js';

function chain(nestedCount: number, rootCode?: string) {
  let cause: unknown;
  for (let level = nestedCount; level > 0; level -= 1) {
    const code =
      level === nestedCount && rootCode ? rootCode : String(42000 + level);
    cause = Object.assign(new Error(`private-cause-${level}`, { cause }), {
      code,
    });
  }
  return new Error('private-outer', { cause });
}

function diagnostics(error: unknown, operation = 'receipt.save') {
  return failureDiagnosticsSchema.parse(
    getSafeErrorDiagnostics(error, { operation }),
  );
}

test('five causes fit and longer verified chains retain the nearest four and root', () => {
  for (const { count, last } of [
    { count: 5, last: '42005' },
    { count: 7, last: '42007' },
    { count: 20, last: '42020' },
  ]) {
    const result = diagnostics(chain(count));
    assert.equal(result.errorType, 'Error');
    assert.equal(result.rootCauseKnown, true);
    assert.deepEqual(
      result.causes?.map((cause) => cause.sqlState),
      ['42001', '42002', '42003', '42004', last],
    );
    assert.equal(result.causesTruncated, count > 5);
    assert.equal(result.causeTruncationReason, count > 5 ? 'limit' : undefined);
    assert.equal(result.omittedCauseCount, count > 5 ? count - 5 : undefined);
  }
});

test('21 causes do not promote an unverified root or expand retry detection', () => {
  const result = diagnostics(chain(21, '57P03'));
  assert.equal(result.rootCauseKnown, false);
  assert.equal(result.causesTruncated, true);
  assert.equal(result.causeTruncationReason, 'limit');
  assert.equal(result.omittedCauseCount, undefined);
  assert.deepEqual(
    result.causes?.map((cause) => cause.sqlState),
    ['42001', '42002', '42003', '42004'],
  );
  assert.doesNotMatch(JSON.stringify(result), /57P03/);

  const verified = chain(7, '57P03');
  assert.equal(diagnostics(verified).causes?.at(-1)?.sqlState, '57P03');
  assert.equal(isTransientDatabaseError(verified), false);
  assert.equal(isTransientDatabaseError(chain(4, '57P03')), true);
});

test('cyclic and unreadable cause edges do not become roots', () => {
  const error = new Error('private-cycle');
  const second = new TypeError('private-second', { cause: error });
  Object.defineProperty(error, 'cause', { value: second });
  const cycle = diagnostics(error);
  assert.equal(cycle.rootCauseKnown, false);
  assert.equal(cycle.causesTruncated, true);
  assert.equal(cycle.causeTruncationReason, 'cycle');
  assert.equal(cycle.omittedCauseCount, undefined);
  assert.deepEqual(cycle.causes, [{ errorType: 'TypeError' }]);

  let getterCalls = 0;
  const unreadable = Object.defineProperty(
    new Error('private-unreadable'),
    'cause',
    {
      get() {
        getterCalls += 1;
        throw new Error('private-getter');
      },
    },
  );
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const edge of [
    unreadable,
    new Error('private-proxy', { cause: revoked.proxy }),
  ]) {
    const result = diagnostics(edge);
    assert.equal(result.rootCauseKnown, false);
    assert.equal(result.causesTruncated, true);
    assert.equal(result.causeTruncationReason, 'unreadable');
    assert.equal(result.omittedCauseCount, undefined);
  }
  assert.equal(getterCalls, 0);
});

function failureAt(
  file: string,
  line: number,
  message: string,
  rootCode = '42703',
) {
  const source = new URL(`../src/${file}`, import.meta.url);
  const error = new Error(message, {
    cause: Object.assign(new RangeError('private SQL query'), {
      code: rootCode,
      table_name: 'private_table_name',
      column_name: 'private_column_name',
    }),
  });
  const body = [
    `    at PRIVATE_SYMBOL (https://private-host.invalid/${file}:4:5)`,
    `    at PRIVATE_SYMBOL (file:///private-machine/src/${file}:4:5)`,
    `    at PRIVATE_SYMBOL (${source.href}:1:2, private-argument)`,
    ...Array.from(
      { length: 24 },
      () => `    at PRIVATE_SYMBOL (${source.href}:${line}:9)`,
    ),
  ];
  error.stack = [`Error: ${message}`, ...body].join('\n');
  return error;
}

test('application frames cap at 20 and fingerprints ignore line drift and private data', () => {
  const first = diagnostics(
    failureAt('http/exception-filter.ts', 25, 'private-first'),
  );
  const repeated = diagnostics(
    failureAt(
      'http/exception-filter.ts',
      125,
      'private-second\n    at forgedFilename (file:///private-place:1:1)',
    ),
  );
  assert.equal(first.fingerprint, repeated.fingerprint);
  assert.equal(first.sqlState, '42703');
  assert.equal(first.stackFrames?.length, 20);
  assert.deepEqual(first.stackFrames[0], {
    file: 'src/http/exception-filter.ts',
    line: 25,
    column: 9,
  });
  const differentOperation = diagnostics(
    failureAt('http/exception-filter.ts', 25, 'private-first'),
    'receipt.delete',
  );
  const differentFile = diagnostics(
    failureAt('lib/dbErrors.ts', 25, 'private-first'),
  );
  const differentRoot = diagnostics(
    failureAt('http/exception-filter.ts', 25, 'private-first', '23503'),
  );
  for (const different of [differentOperation, differentFile, differentRoot]) {
    assert.notEqual(first.fingerprint, different.fingerprint);
  }
  assert.doesNotMatch(
    JSON.stringify([first, repeated]),
    /private|PRIVATE_SYMBOL|forgedFilename|file:\/\//,
  );
});

test('a wrapped AppError preserves its internal cause and omits driver canaries', () => {
  const driver = Object.assign(
    new (class PRIVATE_ERROR_TYPE extends Error {})('private-driver'),
    {
      code: 'PRIVATE_ERROR_CODE',
    },
  );
  const error = new SessionStoreUnavailableError(driver, 42);
  assert.equal(error.cause, driver);
  const result = diagnostics(error);
  assert.equal(result.errorType, 'AppError');
  assert.equal(result.rootCauseKnown, true);
  assert.deepEqual(result.causes, [{ errorType: 'Error' }]);
  assert.equal(result.stackFrames, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private-driver|PRIVATE_ERROR/);
});

test('oversized and hostile stacks are dropped without evaluating an accessor', () => {
  const oversized = new Error('private'.repeat(10_000));
  assert.equal(diagnostics(oversized).stackFrames, undefined);
  let calls = 0;
  const hostile = Object.defineProperty(new Error(), 'stack', {
    get() {
      calls += 1;
      throw new Error('private-stack');
    },
  });
  assert.equal(diagnostics(hostile).stackFrames, undefined);
  assert.equal(calls, 0);
});
