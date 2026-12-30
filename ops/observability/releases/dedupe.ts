import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { type VerifiedRelease, releaseDedupeKey } from './contract.js';

export const DEFAULT_DEDUPE_MAX_ENTRIES = 500;
export const DEFAULT_DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_DEDUPE_FILE_BYTES = 262_144;

export const DEDUPE_ENTRY_STATUSES = ['delivered', 'dropped'] as const;
export type DedupeEntryStatus = (typeof DEDUPE_ENTRY_STATUSES)[number];

const dedupeEntrySchema = z.strictObject({
  key: z.string().min(1).max(320),
  status: z.enum(DEDUPE_ENTRY_STATUSES),
  recordedAtMs: z.int().nonnegative(),
});

const dedupeFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entries: z.array(dedupeEntrySchema).max(2_000),
});

export interface DedupeEntry {
  readonly key: string;
  readonly status: DedupeEntryStatus;
  readonly recordedAtMs: number;
}

export interface ReleaseDedupeStoreOptions {
  readonly filePath?: string;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface ReleaseDedupeStore {
  has(release: VerifiedRelease): boolean;
  get(release: VerifiedRelease): DedupeEntry | undefined;
  record(release: VerifiedRelease, status: DedupeEntryStatus): DedupeEntry;
  entries(): readonly DedupeEntry[];
  save(): Promise<void>;
}

function normalizeBoundedPositiveInt(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError('invalid dedupe store limit');
  }
  return value;
}

function pruneEntries(
  map: Map<string, DedupeEntry>,
  nowMs: number,
  ttlMs: number,
  maxEntries: number,
): void {
  const cutoff = nowMs - ttlMs;
  for (const [key, entry] of map.entries()) {
    if (entry.recordedAtMs < cutoff) {
      map.delete(key);
    }
  }
  if (map.size <= maxEntries) return;
  const sorted = [...map.values()].sort(
    (left, right) => left.recordedAtMs - right.recordedAtMs,
  );
  const removeCount = sorted.length - maxEntries;
  for (const entry of sorted.slice(0, removeCount)) {
    map.delete(entry.key);
  }
}

async function readStoredEntries(filePath: string): Promise<DedupeEntry[]> {
  try {
    const raw = await readFile(filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_DEDUPE_FILE_BYTES) {
      return [];
    }
    const parsedJson: unknown = JSON.parse(raw);
    const parsed = dedupeFileSchema.safeParse(parsedJson);
    if (!parsed.success) return [];
    return parsed.data.entries;
  } catch {
    return [];
  }
}

export async function openReleaseDedupeStore(
  options: ReleaseDedupeStoreOptions = {},
): Promise<ReleaseDedupeStore> {
  const maxEntries = normalizeBoundedPositiveInt(
    options.maxEntries,
    DEFAULT_DEDUPE_MAX_ENTRIES,
    2_000,
  );
  const ttlMs = normalizeBoundedPositiveInt(
    options.ttlMs,
    DEFAULT_DEDUPE_TTL_MS,
    365 * 24 * 60 * 60 * 1_000,
  );
  const now = options.now ?? (() => Date.now());
  const filePath = options.filePath?.trim() || undefined;
  const state = new Map<string, DedupeEntry>();

  if (filePath !== undefined) {
    const loaded = await readStoredEntries(filePath);
    for (const entry of loaded) {
      state.set(entry.key, entry);
    }
    pruneEntries(state, now(), ttlMs, maxEntries);
  }

  function has(release: VerifiedRelease): boolean {
    pruneEntries(state, now(), ttlMs, maxEntries);
    return state.has(releaseDedupeKey(release));
  }

  function get(release: VerifiedRelease): DedupeEntry | undefined {
    pruneEntries(state, now(), ttlMs, maxEntries);
    return state.get(releaseDedupeKey(release));
  }

  function record(
    release: VerifiedRelease,
    status: DedupeEntryStatus,
  ): DedupeEntry {
    const key = releaseDedupeKey(release);
    const recordedAtMs = Math.max(0, Math.floor(now()));
    const entry: DedupeEntry = { key, status, recordedAtMs };
    state.set(key, entry);
    pruneEntries(state, recordedAtMs, ttlMs, maxEntries);
    return entry;
  }

  function entries(): readonly DedupeEntry[] {
    pruneEntries(state, now(), ttlMs, maxEntries);
    return [...state.values()].sort(
      (left, right) => left.recordedAtMs - right.recordedAtMs,
    );
  }

  async function save(): Promise<void> {
    if (filePath === undefined) return;
    const currentEntries = entries();
    const payload = JSON.stringify(
      {
        schemaVersion: 1,
        entries: currentEntries,
      },
      null,
      2,
    );
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Math.floor(now())}.tmp`;
    try {
      await writeFile(tempPath, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  return { has, get, record, entries, save };
}
