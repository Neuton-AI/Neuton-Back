import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNativeError, isProxy } from 'node:util/types';
import { getSafeDatabaseErrorCode, isSqlState } from '../dbErrors.js';
import { AppError, INTERNAL_ERROR_CODE } from '../errors.js';
import {
  type FailureDiagnostics,
  MAX_ARRAY_LENGTH,
  safeFrameSchema,
} from './events.js';

const MAX_INSPECTED_CAUSES = 20;
const MAX_EXPORTED_CAUSES = 5;
const MAX_STACK_LENGTH = 65_536;
const MAX_PROPERTY_DEPTH = 12;
const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const nativeStackProperty = Object.getOwnPropertyDescriptor(
  new Error(),
  'stack',
);
const unreadable = Symbol('unreadable error property');
const framePosition = /^(.+):(\d+):(\d+)$/;
const stableCode = /^[A-Z][A-Z0-9_]{0,95}$/;

type Cause = NonNullable<FailureDiagnostics['causes']>[number];
type Frame = NonNullable<FailureDiagnostics['stackFrames']>[number];
type Truncation = NonNullable<FailureDiagnostics['causeTruncationReason']>;
type CauseWalk = {
  inspected: unknown[];
  root?: { value: unknown };
  truncation?: Truncation;
};
type DiagnosticContext = Pick<
  FailureDiagnostics,
  'errorCode' | 'errorCategory' | 'retryable'
> & {
  operation: string;
};

function readData(value: unknown, key: string): unknown {
  let candidate = value;
  for (let depth = 0; depth < MAX_PROPERTY_DEPTH; depth += 1) {
    if (candidate === null) return undefined;
    if (typeof candidate !== 'object' && typeof candidate !== 'function') {
      return undefined;
    }
    if (isProxy(candidate)) return unreadable;
    const property = Object.getOwnPropertyDescriptor(candidate, key);
    if (property) {
      return Object.hasOwn(property, 'value') ? property.value : unreadable;
    }
    candidate = Reflect.getPrototypeOf(candidate);
  }
  return unreadable;
}

const errorTypes = [
  AppError,
  AggregateError,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
];

function errorType(value: unknown): string {
  if (value === null) return 'null';
  if (isNativeError(value)) {
    let prototype: object | null = Reflect.getPrototypeOf(value);
    for (let depth = 0; prototype && depth < MAX_PROPERTY_DEPTH; depth += 1) {
      if (isProxy(prototype)) break;
      const type = errorTypes.find(
        (candidate) => candidate.prototype === prototype,
      );
      if (type) return type.name;
      prototype = Reflect.getPrototypeOf(prototype);
    }
    return 'Error';
  }
  return typeof value;
}

function classify(value: unknown): Cause {
  const nativeCode = getSafeDatabaseErrorCode(readData(value, 'code'));
  const errorTypeName = errorType(value);
  if (nativeCode && isSqlState(nativeCode)) {
    return { errorType: errorTypeName, sqlState: nativeCode };
  }
  return {
    errorType: errorTypeName,
    ...(nativeCode && { errorCode: nativeCode }),
  };
}

function walkCauses(error: unknown): CauseWalk {
  const inspected: unknown[] = [];
  const seen = new Set([error]);
  let current = error;
  for (;;) {
    const next = readData(current, 'cause');
    if (next === undefined) return { inspected, root: { value: current } };
    if (next === unreadable || isProxy(next)) {
      return { inspected, truncation: 'unreadable' };
    }
    if (seen.has(next)) return { inspected, truncation: 'cycle' };
    if (inspected.length === MAX_INSPECTED_CAUSES) {
      return { inspected, truncation: 'limit' };
    }
    seen.add(next);
    inspected.push(next);
    current = next;
  }
}

export function isApplicationFrameFile(file: string): boolean {
  if (!safeFrameSchema.shape.file.safeParse(file).success) return false;
  const mapFile = file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js.map');
  return (
    existsSync(resolve(projectRoot, file)) ||
    existsSync(resolve(projectRoot, mapFile))
  );
}

function applicationFile(path: string): string | undefined {
  const location = path.startsWith('file:') ? fileURLToPath(path) : path;
  if (!isAbsolute(location)) return undefined;
  const file = relative(projectRoot, location).split(sep).join('/');
  return isApplicationFrameFile(file) ? file : undefined;
}

function parseFrame(frame: string): Frame | undefined {
  const entry = frame.trim();
  if (!entry.startsWith('at ')) return undefined;
  const open = entry.indexOf(' (');
  const position =
    entry.endsWith(')') && open >= 0
      ? entry.slice(open + 2, -1)
      : entry.slice(3);
  const match = framePosition.exec(position);
  if (!match?.[1]) return undefined;
  const file = applicationFile(match[1]);
  const line = Number(match[2]);
  const column = Number(match[3]);
  if (
    !file ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !Number.isSafeInteger(column) ||
    column < 1
  ) {
    return undefined;
  }
  return { file, line, column };
}

function readStack(error: unknown): string | undefined {
  if (!isNativeError(error)) return undefined;
  const name = readData(error, 'name');
  const message = readData(error, 'message');
  if (typeof name !== 'string' || typeof message !== 'string') return undefined;
  if (name.length + message.length > MAX_STACK_LENGTH) return undefined;
  const property = Object.getOwnPropertyDescriptor(error, 'stack');
  if (!property) return undefined;
  if (property.get !== undefined && property.get !== nativeStackProperty?.get) {
    return undefined;
  }
  const stack: unknown = Reflect.get(error, 'stack');
  if (typeof stack !== 'string' || stack.length > MAX_STACK_LENGTH) {
    return undefined;
  }
  const header = message ? `${name}: ${message}\n` : `${name}\n`;
  return stack.startsWith(header) ? stack.slice(header.length) : undefined;
}

function getStackFrames(error: unknown): Frame[] {
  let stack: string | undefined;
  try {
    stack = readStack(error);
  } catch {
    return [];
  }
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const entry of stack.split('\n')) {
    try {
      const frame = parseFrame(entry);
      if (frame) frames.push(frame);
    } catch {
      continue;
    }
    if (frames.length === MAX_ARRAY_LENGTH) break;
  }
  return frames;
}

export function getSafeErrorDiagnostics(
  error: unknown,
  context: DiagnosticContext,
): FailureDiagnostics {
  const { inspected, root, truncation } = walkCauses(error);
  const causeCount = inspected.length;
  const truncated =
    causeCount > MAX_EXPORTED_CAUSES || truncation !== undefined;
  const selected = inspected.slice(
    0,
    truncated ? MAX_EXPORTED_CAUSES - 1 : MAX_EXPORTED_CAUSES,
  );
  if (root && truncated) selected.push(root.value);
  const causeTruncationReason = truncation ?? (truncated ? 'limit' : undefined);
  const outer = classify(error);
  const causes = selected.map(classify);
  const rootClassification = root ? classify(root.value) : undefined;
  const sqlState =
    outer.sqlState ?? causes.find((cause) => cause.sqlState)?.sqlState;
  const errorCode =
    context.errorCode && stableCode.test(context.errorCode)
      ? context.errorCode
      : INTERNAL_ERROR_CODE;
  const errorCategory =
    context.errorCategory ?? (sqlState ? 'database' : 'internal');
  const outerFrames = getStackFrames(error);
  const stackFrames =
    outerFrames.length === 0 && causeCount > 0 && root
      ? getStackFrames(root.value)
      : outerFrames;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        errorCode,
        outer.errorType,
        errorCategory,
        context.operation,
        stackFrames[0]?.file,
        rootClassification ?? 'unknown',
      ]),
    )
    .digest('hex');

  return {
    errorCode,
    errorType: outer.errorType,
    errorCategory,
    fingerprint,
    ...(sqlState && { sqlState }),
    ...(context.retryable !== undefined && { retryable: context.retryable }),
    causes,
    causesTruncated: truncated,
    ...(causeTruncationReason && { causeTruncationReason }),
    ...(root &&
      truncated && { omittedCauseCount: causeCount - selected.length }),
    rootCauseKnown: root !== undefined,
    ...(stackFrames.length > 0 && { stackFrames }),
  };
}
