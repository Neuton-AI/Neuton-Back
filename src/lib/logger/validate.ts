import { Buffer } from 'node:buffer';
import { isProxy } from 'node:util/types';
import {
  EVENT_SCHEMA_VERSION,
  eventSchema,
  type IndependentFailureEvent,
  type IndependentFailureInput,
  MAX_ARRAY_LENGTH,
  MAX_EVENT_BYTES,
  MAX_NESTING_DEPTH,
  MAX_STRING_LENGTH,
  type TelemetryEvent,
  type TrustedContext,
  type TrustedEventContext,
  trustedContextSchema,
  trustedEventContextSchema,
} from './events.js';

export type EventRejectionReason =
  | 'invalid_event'
  | 'invalid_context'
  | 'unsafe_input'
  | 'string_limit'
  | 'array_limit'
  | 'nesting_limit'
  | 'event_size_limit';

type Rejected = { ok: false; rejectionReason: EventRejectionReason };
export type EventValidationResult =
  { ok: true; event: TelemetryEvent } | Rejected;
export type TrustedContextMergeResult =
  { ok: true; context: TrustedEventContext } | Rejected;
export type IndependentFailureResult =
  { ok: true; event: IndependentFailureEvent } | Rejected;

class RejectedInput extends Error {
  readonly reason: EventRejectionReason;

  constructor(reason: EventRejectionReason) {
    super(reason);
    this.reason = reason;
  }
}

const trustedKeys = new Set([
  ...Object.keys(trustedEventContextSchema.shape),
  'schemaVersion',
]);

function rejected(error: unknown): Rejected {
  return {
    ok: false,
    rejectionReason:
      error instanceof RejectedInput ? error.reason : 'unsafe_input',
  };
}

function readDataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
    throw new RejectedInput('unsafe_input');
  }
  return descriptor.value;
}

function recordEntries(value: unknown): [string, unknown][] {
  if (typeof value !== 'object' || value === null || isProxy(value)) {
    throw new RejectedInput('unsafe_input');
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new RejectedInput('unsafe_input');
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > MAX_EVENT_BYTES)
    throw new RejectedInput('event_size_limit');
  return keys.map((key) => {
    if (typeof key !== 'string' || key === '__proto__') {
      throw new RejectedInput('unsafe_input');
    }
    if (key.length > MAX_STRING_LENGTH) throw new RejectedInput('string_limit');
    return [key, readDataProperty(value, key)];
  });
}

type SnapshotBudget = { remainingValues: number; ancestors: Set<object> };

function snapshotArray(
  value: unknown[],
  depth: number,
  budget: SnapshotBudget,
): unknown[] {
  if (value.length > MAX_ARRAY_LENGTH) throw new RejectedInput('array_limit');
  if (Reflect.ownKeys(value).length !== value.length + 1) {
    throw new RejectedInput('unsafe_input');
  }
  return Array.from({ length: value.length }, (_, index) =>
    snapshot(readDataProperty(value, String(index)), depth + 1, budget),
  );
}

function snapshot(
  value: unknown,
  depth: number,
  budget: SnapshotBudget,
): unknown {
  budget.remainingValues -= 1;
  if (budget.remainingValues < 0) throw new RejectedInput('event_size_limit');
  if (typeof value === 'string' && value.length > MAX_STRING_LENGTH) {
    throw new RejectedInput('string_limit');
  }
  if (value === null || typeof value !== 'object') {
    if (
      typeof value === 'function' ||
      typeof value === 'symbol' ||
      typeof value === 'bigint'
    ) {
      throw new RejectedInput('unsafe_input');
    }
    return value;
  }
  if (isProxy(value) || budget.ancestors.has(value))
    throw new RejectedInput('unsafe_input');
  if (depth > MAX_NESTING_DEPTH) throw new RejectedInput('nesting_limit');

  budget.ancestors.add(value);
  try {
    if (Array.isArray(value)) return snapshotArray(value, depth, budget);
    return Object.fromEntries(
      recordEntries(value).map(([key, child]) => [
        key,
        snapshot(child, depth + 1, budget),
      ]),
    );
  } finally {
    budget.ancestors.delete(value);
  }
}

function snapshotRecord(entries: [string, unknown][]): unknown {
  return snapshot(Object.fromEntries(entries), 0, {
    ancestors: new Set(),
    remainingValues: MAX_EVENT_BYTES,
  });
}

function validateWithFixedFields(
  payload: unknown,
  trustedContext: TrustedEventContext,
  fixedFields: [string, unknown][],
): EventValidationResult {
  try {
    const context = trustedEventContextSchema.safeParse(
      snapshotRecord(recordEntries(trustedContext)),
    );
    if (!context.success)
      return { ok: false, rejectionReason: 'invalid_context' };

    const fields = recordEntries(payload).filter(
      ([key]) => !trustedKeys.has(key),
    );
    const record = snapshotRecord([
      ...fields,
      ...Object.entries(context.data),
      ['schemaVersion', EVENT_SCHEMA_VERSION],
      ...fixedFields,
    ]);
    const result = eventSchema.safeParse(record);
    if (!result.success) return { ok: false, rejectionReason: 'invalid_event' };
    if (
      Buffer.byteLength(JSON.stringify(result.data), 'utf8') > MAX_EVENT_BYTES
    ) {
      return { ok: false, rejectionReason: 'event_size_limit' };
    }
    return { ok: true, event: result.data };
  } catch (error) {
    return rejected(error);
  }
}

export function validateEvent(
  payload: unknown,
  trustedContext: TrustedEventContext,
): EventValidationResult {
  return validateWithFixedFields(payload, trustedContext, []);
}

export function mergeTrustedContext(
  context: TrustedEventContext,
  enrichment: TrustedContext,
): TrustedContextMergeResult {
  try {
    const base = trustedEventContextSchema.safeParse(
      snapshotRecord(recordEntries(context)),
    );
    const added = trustedContextSchema.safeParse(
      snapshotRecord(recordEntries(enrichment)),
    );
    if (!base.success || !added.success)
      return { ok: false, rejectionReason: 'invalid_context' };

    const baseFields = new Map(Object.entries(base.data));
    for (const [key, value] of Object.entries<string | undefined>(added.data)) {
      if (value === undefined) continue;
      const previous = baseFields.get(key);
      if (previous !== undefined && previous !== value) {
        return { ok: false, rejectionReason: 'invalid_context' };
      }
      baseFields.set(key, value);
    }
    const merged = trustedEventContextSchema.safeParse(
      Object.fromEntries(baseFields),
    );
    if (!merged.success)
      return { ok: false, rejectionReason: 'invalid_context' };
    return { ok: true, context: merged.data };
  } catch (error) {
    return rejected(error);
  }
}

export function createIndependentFailureEvent(
  payload: IndependentFailureInput,
  trustedContext: TrustedEventContext,
): IndependentFailureResult {
  const result = validateWithFixedFields(payload, trustedContext, [
    ['event', 'independent_failure_recorded'],
    ['level', 'error'],
    ['outcome', 'failure'],
  ]);
  if (!result.ok) return result;
  if (result.event.event !== 'independent_failure_recorded') {
    return { ok: false, rejectionReason: 'invalid_event' };
  }
  return { ok: true, event: result.event };
}
