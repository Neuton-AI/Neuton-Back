import { z } from 'zod';
import { hasShopPermission, type ShopPermission } from '../identity/authorization.js';
import type { ActorContext, ShopRole } from '../identity/contracts.js';
const documentKind = z.enum(['receipt', 'recipe', 'order']);
export type DocumentKind = z.infer<typeof documentKind>;
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');
const changePosition = z.object({
  revision,
  kind: documentKind,
  id: z.string().uuid(),
});
export const changesSchema = z.object({
  cursor: revision.optional(),
  accessKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  page: z.object({ through: revision, after: changePosition }).optional(),
}).strict().refine(({ cursor, accessKey, page }) => !(cursor || page) || !!accessKey);
export type ChangesRequest = z.infer<typeof changesSchema>;
export const documentReadPermissions = {
  receipt: 'receipts.view',
  recipe: 'recipes.view',
  order: 'orders.view',
} as const satisfies Record<DocumentKind, ShopPermission>;

export function readableDocumentKinds(role: ShopRole): DocumentKind[] {
  return documentKind.options.filter((kind) =>
    hasShopPermission(role, documentReadPermissions[kind]),
  );
}

export const syncVersionSchema = z.union([z.string().regex(/^[1-9]\d*$/).transform(Number), z.number()])
  .pipe(z.number().int().positive().safe());
export interface SyncMutation {
  action: { permission: ShopPermission };
  /** Project the outgoing body or error details using the current actor. */
  projectResponse?: (actor: ActorContext, body: unknown) => unknown;
  mutationId: unknown;
  version: unknown;
  baseVersion?: unknown;
  kind: DocumentKind;
  documentId: string | null;
  method: string;
  path: string;
  body: unknown;
  status: number;
  /** Return 404 for a missing scoped document after checking for a replay. */
  requireExistingDocument?: boolean;
  /** Internal caller policy; applied before the outer transaction's first read. */
  transactionIsolation?: 'serializable';
}

export type ParsedSyncMutation = Omit<SyncMutation, 'mutationId' | 'version' | 'baseVersion' | 'documentId'> & {
  id: string;
  parsedVersion: number;
} & (
  | { documentId: string; baseVersion: number }
  | { documentId: null; baseVersion?: never }
);
