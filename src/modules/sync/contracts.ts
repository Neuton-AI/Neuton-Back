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
  action?: { permission: ShopPermission };
  /** Transitional role restriction for callers without an action. */
  allowedRoles?: readonly ShopRole[];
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
  /** Internal caller policy; applied before the outer transaction's first read. */
  transactionIsolation?: 'serializable';
}
