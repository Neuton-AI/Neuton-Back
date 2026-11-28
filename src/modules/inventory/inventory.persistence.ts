import { and, asc, eq, sql } from 'drizzle-orm';
import { Inject, Injectable } from '@nestjs/common';
import { db, type Database } from '../../db/client.js';
import type { TransactionalDatabase } from '../../db/types.js';
import { inventoryItems } from '../../db/schema/index.js';
import type { InventoryItem } from '../../db/schema/catalog.js';
import { adjustInventory } from '../../lib/inventoryAdjustments.js';
import type { InventoryQuery, InventoryDto } from './contracts.js';
export const INVENTORY_DATABASE = Symbol('INVENTORY_DATABASE');

export function mapInventory(item: InventoryItem): Omit<InventoryDto, 'isLowStock'> {
  return {
    id: item.id, shopId: item.shopId, categoryId: item.categoryId,
    name: item.name, rawMaterialName: item.rawMaterialName, sku: item.sku,
    imageUrl: item.imageUrl, unit: item.unit, baseUnit: item.baseUnit,
    baseUnitAmount: item.baseUnitAmount, baseUnitCost: item.baseUnitCost,
    baseUnitAverageCost: item.baseUnitAverageCost, currentQuantity: item.currentQuantity,
    reorderLevel: item.reorderLevel, lastUnitCost: item.lastUnitCost,
    averageUnitCost: item.averageUnitCost, isActive: item.isActive,
    createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString(),
  };
}
@Injectable()
export class InventoryPersistence {
  constructor(@Inject(INVENTORY_DATABASE) readonly database: TransactionalDatabase = db) {}

  adjust(input: Parameters<typeof adjustInventory>[1]) {
    return adjustInventory(this.database as Database, input);
  }

  async listInventory(shopId: string, query: InventoryQuery): Promise<Omit<InventoryDto, 'isLowStock'>[]> {
    const conditions = [eq(inventoryItems.shopId, shopId)];
    if (!query.includeInactive) conditions.push(eq(inventoryItems.isActive, true));
    if (query.search) conditions.push(sql`${inventoryItems.name} ilike ${`%${query.search}%`}`);
    if (query.lowStockOnly) conditions.push(
      sql`${inventoryItems.reorderLevel} is not null and ${inventoryItems.currentQuantity} <= ${inventoryItems.reorderLevel}`,
    );
    const rows = await this.database.select().from(inventoryItems)
      .where(and(...conditions)).orderBy(asc(inventoryItems.name));
    return rows.map(mapInventory);
  }
}
