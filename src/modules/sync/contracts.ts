import { z } from 'zod';
import type { DocumentMeta } from '../../lib/documentSync.js';
import { hasShopPermission, type ShopPermission } from '../identity/authorization.js';
import type { ActorContext, ShopRole } from '../identity/contracts.js';
export const metaSchema = z.object({
  kind: z.enum(['receipt', 'recipe', 'order']),
  id: z.string().uuid(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  deleted: z.boolean().optional(),
  baseUpdatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const checkSchema = z.object({
  documents: z.array(metaSchema).max(20000),
});
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => value.length < 19 || value <= '9223372036854775807');
const changePosition = z.object({
  revision,
  kind: metaSchema.shape.kind,
  id: metaSchema.shape.id,
});
export const changesSchema = z.object({
  cursor: revision.optional(),
  accessKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  page: z.object({ through: revision, after: changePosition }).optional(),
}).refine(({ cursor, accessKey, page }) => !(cursor || page) || !!accessKey);
export type ChangesRequest = z.infer<typeof changesSchema>;
export const documentReadPermissions = {
  receipt: 'receipts.view',
  recipe: 'recipes.view',
  order: 'orders.view',
} as const satisfies Record<DocumentMeta['kind'], ShopPermission>;

export function readableDocumentKinds(role: ShopRole): DocumentMeta['kind'][] {
  return metaSchema.shape.kind.options.filter((kind) =>
    hasShopPermission(role, documentReadPermissions[kind]),
  );
}

export const syncVersionSchema = z.coerce
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
export interface SyncMutation {
  action: { permission: ShopPermission };
  /** Project the outgoing body or error details using the current actor. */
  projectResponse?: (actor: ActorContext, body: unknown) => unknown;
  mutationId: unknown;
  version: unknown;
  baseVersion?: unknown;
  kind: 'receipt' | 'recipe' | 'order';
  documentId: string | null;
  method: string;
  path: string;
  body: unknown;
  status: number;
  /** Return 404 for a missing scoped document after checking for a replay. */
  requireExistingDocument?: boolean;
  requireVersionedEdit?: boolean;
  /** Internal caller policy; applied before the outer transaction's first read. */
  transactionIsolation?: 'serializable';
}
