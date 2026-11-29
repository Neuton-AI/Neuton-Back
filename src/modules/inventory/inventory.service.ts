import { Inject, Injectable } from '@nestjs/common';
import type { ActorContext } from '../identity/contracts.js';
import { requireShopPermission } from '../identity/authorization.js';
import { toNumber } from '../../lib/money.js';
import { InventoryPersistence } from './inventory.persistence.js';
import type { InventoryQuery, InventoryDto } from './contracts.js';
import { inventoryAdjustmentKeySchema, inventoryAdjustmentSchema } from '../../lib/inventoryAdjustments.js';
@Injectable()
export class InventoryService {
  constructor(
    @Inject(InventoryPersistence) private readonly persistence: InventoryPersistence,
  ) {}

  async adjustInventory(
    actor: ActorContext,
    body: unknown,
    key: unknown,
  ): Promise<{ adjusted: number; ids: string[] }> {
    requireShopPermission(actor, 'inventory.adjust');
    return this.persistence.adjust({
      shopId: actor.shop.id,
      userId: actor.user.id,
      key: inventoryAdjustmentKeySchema.parse(key),
      adjustments: inventoryAdjustmentSchema.parse(body).adjustments,
    });
  }

  async inventory(
    actor: ActorContext,
    query: InventoryQuery,
  ): Promise<{ items: InventoryDto[] }> {
    requireShopPermission(actor, 'inventory.view');
    const items = await this.persistence.listInventory(actor.shop.id, query);
    return {
      items: items.map((item) => ({
        ...item,
        isLowStock:
          item.reorderLevel !== null &&
          toNumber(item.currentQuantity) <= toNumber(item.reorderLevel),
      })),
    };
  }
}
