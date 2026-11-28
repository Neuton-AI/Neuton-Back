import { z } from 'zod';

const queryBoolean = z
  .union([
    z.boolean(),
    z.enum(['true', 'false']).transform((value) => value === 'true'),
  ])
  .default(false);
export const inventoryQuerySchema = z
  .object({
    search: z.string().trim().max(120).optional(),
    lowStockOnly: queryBoolean,
    includeInactive: queryBoolean,
  })
  .strict();
export type InventoryQuery = z.infer<typeof inventoryQuerySchema>;

export interface InventoryDto {
  id: string;
  shopId: string;
  categoryId: string | null;
  name: string;
  rawMaterialName: string;
  sku: string | null;
  imageUrl: string | null;
  unit: string;
  baseUnit: string;
  baseUnitAmount: string;
  baseUnitCost: string;
  baseUnitAverageCost: string;
  currentQuantity: string;
  reorderLevel: string | null;
  lastUnitCost: string | null;
  averageUnitCost: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  isLowStock: boolean;
}
