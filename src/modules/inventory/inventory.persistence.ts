import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import type { InventoryItem } from '../../db/schema/catalog.js';
import { inventoryItems } from '../../db/schema/index.js';
import type { TransactionalDatabase } from '../../db/types.js';
import { adjustInventory } from '../../lib/inventoryAdjustments.js';
import { escapeLikePattern } from '../../lib/recipeName.js';
import type { InventoryDto, InventoryQuery } from './contracts.js';
export const INVENTORY_DATABASE = Symbol('INVENTORY_DATABASE');

function mapInventory(item: InventoryItem): Omit<InventoryDto, 'isLowStock'> {
  return {
    id: item.id,
    shopId: item.shopId,
    categoryId: item.categoryId,
    name: item.name,
    rawMaterialName: item.rawMaterialName,
    sku: item.sku,
    imageUrl: item.imageUrl,
    unit: item.unit,
    baseUnit: item.baseUnit,
    baseUnitAmount: item.baseUnitAmount,
    baseUnitCost: item.baseUnitCost,
    baseUnitAverageCost: item.baseUnitAverageCost,
    currentQuantity: item.currentQuantity,
    reorderLevel: item.reorderLevel,
    lastUnitCost: item.lastUnitCost,
    averageUnitCost: item.averageUnitCost,
    isActive: item.isActive,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}
@Injectable()
export class InventoryPersistence {
  readonly database: TransactionalDatabase;

  constructor(
    @Inject(INVENTORY_DATABASE) database: TransactionalDatabase = db,
  ) {
    this.database = database;
  }

  adjust(input: Parameters<typeof adjustInventory>[1]) {
    return adjustInventory(this.database, input);
  }

  async listInventory(
    shopId: string,
    query: InventoryQuery,
  ): Promise<Omit<InventoryDto, 'isLowStock'>[]> {
    const conditions = [eq(inventoryItems.shopId, shopId)];
    if (!query.includeInactive)
      conditions.push(eq(inventoryItems.isActive, true));
    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`;
      conditions.push(sql`${inventoryItems.name} ILIKE ${pattern} ESCAPE '\\'`);
    }
    if (query.lowStockOnly)
      conditions.push(
        sql`${inventoryItems.reorderLevel} is not null and ${inventoryItems.currentQuantity} <= ${inventoryItems.reorderLevel}`,
      );
    const rows = await this.database
      .select()
      .from(inventoryItems)
      .where(and(...conditions))
      .orderBy(asc(inventoryItems.name));
    return rows.map(mapInventory);
  }
}
