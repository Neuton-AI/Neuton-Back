import { z } from 'zod';
import { existingPasswordSchema, newPasswordSchema } from '../identity/password-policy.js';
import { htmlFree } from '../../lib/safeText.js';
import type { ShopPermission } from '../identity/authorization.js';
import type { ShopRole } from '../identity/contracts.js';
export const shopSettingsSchema = z.object({
  name: htmlFree(z.string().trim().min(2).max(120)).optional(),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(
      /^[a-z0-9-]+$/,
      'Slug may only contain lowercase letters, numbers and dashes',
    )
    .optional(),
  storeAddress: htmlFree(z.string().trim().max(300)).nullable().optional(),
  targetProfitMargin: z.coerce.number().min(0).max(999).optional(),
  hourlyLaborCost: z.coerce.number().min(0).max(100_000).optional(),
  /** Store default for new order fees; zero is a valid default, not a minimum. */
  deliveryBaseFee: z.coerce.number().min(0).max(100_000).optional(),
  currency: htmlFree(z.string().trim().length(3).toUpperCase()).optional(),
  timezone: htmlFree(z.string().trim().min(1).max(80)).optional(),
});

export const deleteShopSchema = z.object({
  name: z.string(),
}).strict();

export function shopNameMatches(storedName: string, typedName: string) {
  return storedName === typedName;
}

export const createShopSchema = z.object({
  name: htmlFree(z.string().trim().min(2).max(120)),
  countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/, 'Enter a two-letter country code').toUpperCase(),
  storeAddress: htmlFree(z.string().trim().max(300)).optional(),
  targetProfitMargin: z.coerce.number().min(0).max(999).default(35),
  hourlyLaborCost: z.coerce.number().min(0).max(100_000).default(18),
  /** Keep the existing new-shop default while using it as the default order fee. */
  deliveryBaseFee: z.coerce.number().min(0).max(100_000).default(3),
});

export const updateProfileSchema = z.object({
  fullName: htmlFree(z.string().trim().min(1).max(120)).nullable().optional(),
  avatarUrl: z.string().trim().url().max(500).nullable().optional(),
});

export const passwordSchema = z.object({
  currentPassword: existingPasswordSchema,
  newPassword: newPasswordSchema,
});
export interface ShopDto {
  id: string;
  name: string;
  slug: string;
  lastOrderNumber: number;
  currency: string;
  countryCode: string | null;
  timezone: string;
  storeAddress: string | null;
  targetProfitMargin: string;
  hourlyLaborCost: string;
  /** Store default delivery fee; existing stored values are preserved. */
  deliveryBaseFee: string;
  /** @deprecated Historical compatibility value, not a shop preview multiplier. */
  deliveryRatePerKm: string;
  createdAt: string;
  updatedAt: string;
}
export interface ProfileDto {
  id: string;
  fullName: string | null;
  avatarUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ShopOperatingDefaults = Pick<ShopDto, 'id' | 'name' | 'currency' | 'timezone' | 'deliveryBaseFee'>;

export interface SessionMembershipDto {
  shop: ShopDto | ShopOperatingDefaults;
  role: ShopRole;
  /** Effective grants for this membership, derived by the server. */
  permissions: ShopPermission[];
}
