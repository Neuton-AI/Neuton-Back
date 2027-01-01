import { z } from 'zod';
import type { ShopRole } from '../../db/schema/enums.js';
import { INVITABLE_SHOP_ROLES } from '../../db/schema/shop-invitations.js';
import { signupEmail } from '../identity/signup-fields.js';

export const sendShopInvitationSchema = z
  .object({
    email: signupEmail,
    offeredRole: z.enum(INVITABLE_SHOP_ROLES),
  })
  .strict();

export type SendShopInvitation = z.infer<typeof sendShopInvitationSchema>;
export const shopInvitationIdSchema = z.guid();
export const shopTeamMembershipIdSchema = z.guid();
export const changeShopTeamRoleSchema = z
  .object({
    role: z.enum(INVITABLE_SHOP_ROLES),
  })
  .strict();
export type ShopTeamRole = z.infer<typeof changeShopTeamRoleSchema>['role'];
export const readShopInvitationsSchema = z
  .object({
    invitationIds: z.array(shopInvitationIdSchema).min(1).max(100),
  })
  .strict();

export interface ShopTeamMember {
  id: string;
  fullName: string | null;
  email: string;
  role: ShopRole;
}

export interface OutgoingShopInvitation {
  id: string;
  recipientId: string;
  offeredRole: SendShopInvitation['offeredRole'];
  fullName: string | null;
  email: string;
  createdAt: string;
}
