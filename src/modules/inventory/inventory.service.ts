import { Inject, Injectable } from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import {
  inventoryAdjustmentKeySchema,
  inventoryAdjustmentSchema,
} from '../../lib/inventoryAdjustments.js';
import { toNumber } from '../../lib/money.js';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type { InventoryDto, InventoryQuery } from './contracts.js';
import { InventoryPersistence } from './inventory.persistence.js';
@Injectable()
export class InventoryService {
  private readonly persistence: InventoryPersistence;

  constructor(@Inject(InventoryPersistence) persistence: InventoryPersistence) {
    this.persistence = persistence;
  }

  async adjustInventory(
    actor: ActorContext,
    body: unknown,
    key: unknown,
  ): Promise<{ adjusted: number; ids: string[] }> {
    requireShopPermission(actor, 'inventory.adjust');
    return this.persistence.adjust({
      shopId: actor.shop.id,
      userId: actor.user.id,
      key: parseRequest(inventoryAdjustmentKeySchema, key),
      adjustments: parseRequest(inventoryAdjustmentSchema, body).adjustments,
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
