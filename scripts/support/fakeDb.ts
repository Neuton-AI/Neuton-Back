/**
 * A stand-in for the Drizzle client.
 *
 * Drizzle's query builder is chainable and resolves when awaited, so the double
 * records every statement, then answers from a per-table FIFO of scripted rows.
 * Calls are keyed by `op:table` rather than by position, which keeps a test
 * readable and survives a query moving within the same function.
 *
 * `transaction` hands the double back to its callback, matching Drizzle's
 * behaviour, and calls are tagged with whether they were issued inside a
 * transaction so a test can assert on that without asserting on *which* handle
 * was used.
 */

import type { SQL } from 'drizzle-orm';
import * as schema from '../../src/db/schema/index.js';

export type DbOperation = 'select' | 'insert' | 'update' | 'delete' | 'execute';

export interface RecordedCall {
  op: DbOperation;
  table: string;
  /** Payload passed to `.values(...)`. */
  values?: unknown;
  /** Payload passed to `.set(...)`. */
  set?: Record<string, unknown>;
  /** Payload passed to `.limit(...)`, when the statement used one. */
  limit?: number;
  /** Columns passed to `select(...)`, so a test can assert on what a read asks for. */
  fields?: unknown;
  /** Join kinds in issue order — how a read reacts to a missing joined row. */
  joins?: string[];
  /** Sort keys in issue order — how a read pins the order it answers with. */
  orderBys?: unknown[];
  inTransaction: boolean;
}

export type FakeResponses = Record<string, unknown[]>;

export const availableRecipeQuota: FakeResponses = {
  'execute:sql': [
    [],
    [
      {
        startsAt: '2026-12-01T00:00:00Z',
        endsAt: '2027-01-01T00:00:00Z',
        timezone: 'UTC',
      },
    ],
    [
      {
        plan: 'free',
        savedRecipes: 0,
        reservedRecipes: 0,
        processedReceipts: 0,
        reservedReceipts: 0,
      },
    ],
  ],
};

const TABLE_NAMES = new Map<object, string>();
for (const [exportName, value] of Object.entries(schema)) {
  if (typeof value === 'object') {
    TABLE_NAMES.set(value, exportName);
  }
}

export function tableName(table: unknown): string {
  if (table !== null && typeof table === 'object') {
    const name = TABLE_NAMES.get(table);
    if (name) return name;
  }
  throw new Error(`fakeDb: unknown table ${String(table)}`);
}

const THEN_METHOD = 'then';

export class FakeQuery implements PromiseLike<unknown> {
  private payload?: unknown;
  private patch?: Record<string, unknown>;
  private rowLimit?: number;
  private readonly joinKinds: string[] = [];
  private readonly sortKeys: unknown[] = [];
  private readonly db: FakeDb;
  private readonly op: DbOperation;
  private table: string;
  private readonly fields: unknown;

  constructor(db: FakeDb, op: DbOperation, table: string, fields?: unknown) {
    this.db = db;
    this.op = op;
    this.table = table;
    this.fields = fields;
  }

  from(table: unknown): this {
    this.table = tableName(table);
    return this;
  }

  where(): this {
    return this;
  }

  orderBy(...keys: unknown[]): this {
    this.sortKeys.push(...keys);
    return this;
  }

  /**
   * `select … for update` is a row-lock hint, not a different result set, so the
   * double records the statement and answers from the same scripted queue. A test
   * that needs to assert on locking asserts on the code that issues it.
   */
  for(): this {
    return this;
  }

  groupBy(): this {
    return this;
  }

  innerJoin(): this {
    this.joinKinds.push('innerJoin');
    return this;
  }

  leftJoin(): this {
    this.joinKinds.push('leftJoin');
    return this;
  }

  limit(count: number): this {
    this.rowLimit = count;
    return this;
  }

  offset(): this {
    return this;
  }

  returning(): this {
    return this;
  }

  onConflictDoUpdate(): this {
    return this;
  }

  onConflictDoNothing(): this {
    return this;
  }

  values(payload: unknown): this {
    this.payload = payload;
    return this;
  }

  set(patch: Record<string, unknown>): this {
    this.patch = patch;
    return this;
  }

  [THEN_METHOD]<A, B>(
    onFulfilled?: ((value: unknown) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    let result: Promise<unknown>;
    try {
      const settled = this.db.settle({
        op: this.op,
        table: this.table,
        values: this.payload,
        set: this.patch,
        limit: this.rowLimit,
        fields: this.fields,
        joins: this.joinKinds,
        orderBys: this.sortKeys,
      });
      result = Promise.resolve(settled);
    } catch (error) {
      result = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return result.then(onFulfilled, onRejected);
  }
}

export class FakeDb {
  readonly calls: RecordedCall[] = [];
  /** Number of times `transaction` was entered. */
  transactionCount = 0;

  private readonly queues = new Map<string, unknown[]>();
  private readonly failures = new Map<string, Error>();
  private depth = 0;

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  constructor(responses: FakeResponses = {}) {
    for (const [key, rows] of Object.entries(responses)) {
      this.queues.set(key, [...rows]);
    }
  }

  /** Seeds an extra scripted result for a later statement on the same table. */
  push(op: DbOperation, table: string, rows: unknown): this {
    const key = `${op}:${table}`;
    this.queues.set(key, [...(this.queues.get(key) ?? []), rows]);
    return this;
  }

  /** Seeds a prerequisite read before existing domain-query fixtures. */
  prepend(op: DbOperation, table: string, rows: unknown): this {
    const key = `${op}:${table}`;
    this.queues.set(key, [rows, ...(this.queues.get(key) ?? [])]);
    return this;
  }

  /** Makes the statement reject, standing in for a database error. */
  failOn(op: DbOperation, table: string, error: Error): this {
    this.failures.set(`${op}:${table}`, error);
    return this;
  }

  select(fields?: unknown): FakeQuery {
    return new FakeQuery(this, 'select', '', fields);
  }

  insert(table: unknown): FakeQuery {
    return new FakeQuery(this, 'insert', tableName(table));
  }

  update(table: unknown): FakeQuery {
    return new FakeQuery(this, 'update', tableName(table));
  }

  delete(table: unknown): FakeQuery {
    return new FakeQuery(this, 'delete', tableName(table));
  }

  execute(query: SQL): Promise<unknown> {
    return Promise.resolve(
      this.settle({ op: 'execute', table: 'sql', values: query }),
    );
  }

  transactionIsolation?: string;
  setTransaction(config: { isolationLevel?: string }): Promise<void> {
    this.transactionIsolation = config.isolationLevel;
    return Promise.resolve();
  }

  async transaction<T>(run: (tx: FakeDb) => Promise<T>): Promise<T> {
    this.transactionCount++;
    this.depth++;
    try {
      return await run(this);
    } finally {
      this.depth--;
    }
  }

  settle(call: Omit<RecordedCall, 'inTransaction'>): unknown {
    const recorded: RecordedCall = { ...call, inTransaction: this.depth > 0 };
    this.calls.push(recorded);
    const key = `${recorded.op}:${recorded.table}`;
    const failure = this.failures.get(key);
    if (failure) throw failure;
    const queue = this.queues.get(key);
    if (!queue || queue.length === 0) return [];
    return queue.shift();
  }

  /** Every recorded statement against one table, in issue order. */
  callsTo(op: DbOperation, table: string): RecordedCall[] {
    return this.calls.filter((call) => call.op === op && call.table === table);
  }

  /** `op:table` for every statement, in issue order. Pins the query *count* too. */
  callSequence(): string[] {
    return this.calls.map((call) => `${call.op}:${call.table}`);
  }

  /**
   * The single recorded statement, failing loudly when there is not exactly one.
   * @throws {Error} when the statement did not happen exactly once.
   */
  onlyCallTo(op: DbOperation, table: string): RecordedCall {
    const matches = this.callsTo(op, table);
    const [match] = matches;
    if (!match || matches.length !== 1) {
      throw new Error(
        `fakeDb: expected exactly one ${op} on ${table}, saw ${matches.length}`,
      );
    }
    return match;
  }
}
