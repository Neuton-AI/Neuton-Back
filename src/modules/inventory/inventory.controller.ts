import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { inventoryQuerySchema } from './contracts.js';
import { InventoryService } from './inventory.service.js';
@Controller('api/v1')
@UseGuards(ShopGuard)
export class InventoryController {
  private readonly inventoryService: InventoryService;

  constructor(@Inject(InventoryService) inventoryService: InventoryService) {
    this.inventoryService = inventoryService;
  }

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
    return this.inventoryService.inventory(
      actor,
      parseRequest(inventoryQuerySchema, query),
    );
  }
}
