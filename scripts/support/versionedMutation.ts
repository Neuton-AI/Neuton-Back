import { randomUUID } from 'node:crypto';
import type { FakeDb } from './fakeDb.js';

export function versionedMutationHeaders(baseVersion = 100) {
  return {
    'x-sync-id': randomUUID(),
    'x-sync-version': String(baseVersion + 1),
    'x-sync-base-version': String(baseVersion),
  };
}

/** Script the sync guard for one request against an existing, current document. */
export function queueVersionedMutation(
  db: FakeDb,
  documentId: string,
  baseVersion = 100,
) {
  db.push('execute', 'sql', []) // Shop advisory lock.
    .push('execute', 'sql', []) // No prior mutation to replay.
    .push('execute', 'sql', [{ id: documentId }]) // Scoped document lock.
    .push('execute', 'sql', [{ updated_at: baseVersion, deleted: false }])
    .push('execute', 'sql', []) // Set the transaction's sync version.
    .push('execute', 'sql', []); // Set the transaction's document ID.
  return versionedMutationHeaders(baseVersion);
}
