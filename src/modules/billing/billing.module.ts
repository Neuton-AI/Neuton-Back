import { Controller, Get, Header, Module, UseGuards } from '@nestjs/common';
import { db } from '../../db/client.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { PaddleWebhookController } from './paddleWebhook.controller.js';
import { readShopUsage } from './usage.persistence.js';

@Controller('api/v1/billing')
@UseGuards(ShopGuard)
class BillingController {
  @Get('usage')
  @Header('Cache-Control', 'no-store')
  async usage(@CurrentActor() actor: ActorContext) {
    const usage = await db.transaction(async (transaction) => {
      return readShopUsage(transaction, actor.shop.id, new Date());
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    return { ...usage, canManageBilling: actor.role === 'owner' };
  }
}

@Module({ imports: [IdentityModule], controllers: [BillingController, PaddleWebhookController] })
export class BillingModule {}
