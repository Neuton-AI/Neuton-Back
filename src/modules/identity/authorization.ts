import type { ShopRole } from '../../db/schema/enums.js';
import { forbidden } from '../../lib/errors.js';
import type { ActorContext } from './contracts.js';

const memberPermissions = [
  'orders.view',
  'orders.create',
  'orders.edit',
  'recipes.view',
  'receipts.view',
  'receipts.upload',
  'inventory.view',
  'payments.view',
  'payments.record',
  'team.view',
] as const;

const adminPermissions = [
  ...memberPermissions,
  'orders.mark_delivered',
  'orders.undo_delivery',
  'orders.cancel',
  'recipes.create',
  'recipes.edit',
  'recipes.verify',
  'recipes.archive',
  'receipts.edit_draft',
  'receipts.verify',
  'inventory.adjust',
  'payments.record_refund',
  'settings.view',
  'team.view_invitations',
  'team.invite_member',
  'team.cancel_member_invitation',
  'team.remove_member',
] as const;

const shopPermissionsByRole = {
  member: memberPermissions,
  admin: adminPermissions,
  owner: [
    ...adminPermissions,
    'orders.view_profit',
    'dashboard.view_financials',
    'settings.edit',
    'team.invite_admin',
    'team.cancel_admin_invitation',
    'team.promote_member',
    'team.demote_admin',
    'team.remove_admin',
  ],
} as const satisfies Record<ShopRole, readonly string[]>;

export type ShopPermission = (typeof shopPermissionsByRole)[ShopRole][number];

function permissionsForRole(role: string | null | undefined): readonly ShopPermission[] {
  if (role === 'member' || role === 'admin' || role === 'owner') {
    return shopPermissionsByRole[role];
  }
  return [];
}

export function getShopPermissions(role: string | null | undefined): ShopPermission[] {
  return [...permissionsForRole(role)];
}

export function hasShopPermission(role: string | null | undefined, permission: string): boolean {
  return permissionsForRole(role).some((grant) => grant === permission);
}

export function requireShopPermission(
  actor: Pick<ActorContext, 'role'> | null | undefined,
  permission: ShopPermission,
): void {
  if (!hasShopPermission(actor?.role, permission)) {
    throw forbidden();
  }
}

/** Call in the use case so every entry point enforces the same policy. */
export function requireActorRole(actor: ActorContext, allowedRoles: readonly ShopRole[]): void {
  if (!allowedRoles.includes(actor.role)) {
    throw forbidden(`Requires one of the roles: ${allowedRoles.join(', ')}`);
  }
}
