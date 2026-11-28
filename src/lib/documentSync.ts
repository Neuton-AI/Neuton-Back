export type DocumentMeta = {
  kind: 'receipt' | 'recipe' | 'order';
  id: string;
  updatedAt: number;
  deleted?: boolean;
  baseUpdatedAt?: number;
};

export const documentKey = (document: DocumentMeta) => `${document.kind}:${document.id.toLowerCase()}`;

/** Tombstones win over offline edits: deleted domain records cannot be recreated by a patch. */
export function compareDocuments(
  local: DocumentMeta[],
  server: DocumentMeta[],
) {
  const localById = new Map(local.map((document) => [documentKey(document), document]));
  const serverById = new Map(
    server.map((document) => [documentKey(document), document]),
  );
  const toPush: DocumentMeta[] = [];
  const toPull: DocumentMeta[] = [];
  for (const remote of server) {
    const own = localById.get(documentKey(remote));
    if (
      !own ||
      (remote.deleted && !own.deleted) ||
      // Older clients represented recipe archives as local tombstones.
      (remote.kind === 'recipe' && !remote.deleted && own.deleted && remote.updatedAt >= own.updatedAt) ||
      (own.baseUpdatedAt !== undefined && remote.updatedAt !== own.baseUpdatedAt) ||
      remote.updatedAt > own.updatedAt
    )
      toPull.push(remote);
    else if (own.updatedAt > remote.updatedAt && !remote.deleted)
      toPush.push(own);
  }
  for (const own of local) {
    if (!serverById.has(documentKey(own)) && !own.deleted)
      toPull.push({ ...own, deleted: true });
  }
  return { toPush, toPull };
}
