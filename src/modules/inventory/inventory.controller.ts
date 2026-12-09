import { Body, Controller, Get, Headers, HttpCode, Inject, Post, Query, UseGuards } from '@nestjs/common';
import { ShopGuard } from '../identity/shop.guard.js';
import { CurrentActor } from '../identity/current-actor.js';
import type { ActorContext } from '../identity/contracts.js';
import { inventoryQuerySchema } from './contracts.js';
import { InventoryService } from './inventory.service.js';
@Controller('api/v1')
@UseGuards(ShopGuard)
export class InventoryController {
  constructor(@Inject(InventoryService) private readonly inventoryService: InventoryService) {}

  @Post('inventory/adjust')
  @HttpCode(200)
  adjust(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key: unknown,
  ) {
    return this.inventoryService.adjustInventory(actor, body, key);
  }

  @Get('inventory')
  inventory(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.inventoryService.inventory(actor, inventoryQuerySchema.parse(query));
  }
}
