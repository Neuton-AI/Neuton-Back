import { Body, Controller, Delete, Get, Header, HttpCode, Module, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { db } from '../../db/client.js';
import { AppError, forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { PaddleWebhookController } from './paddleWebhook.controller.js';
import { readShopUsage } from './usage.persistence.js';
import { CheckoutService, configuredCheckout, readCheckoutOptions } from './checkout.js';
import { openPortal, readPortalOptions } from './portal.js';

const checkoutRequest = z.object({
  plan: z.enum(['solo', 'team']),
  billingEmail: z.string().trim().toLowerCase().email().max(254).optional(),
  verifyOnly: z.boolean().optional(),
}).strict();

function ownerCheckout(actor: ActorContext) {
  if (actor.role !== 'owner') throw forbidden('Only a shop owner can manage checkout');
  const config = configuredCheckout();
  if (!config) throw new AppError(503, 'BILLING_CHECKOUT_UNAVAILABLE', 'Checkout is temporarily unavailable.');
  return new CheckoutService(db, config);
}

@Controller('api/v1/billing')
@UseGuards(ShopGuard)
class BillingController {
  @Get('usage')
  @Header('Cache-Control', 'no-store')
  async usage(@CurrentActor() actor: ActorContext) {
    return db.transaction(async (transaction) => {
      const usage = await readShopUsage(transaction, actor.shop.id, new Date());
      const canManageBilling = actor.role === 'owner';
      const checkout = canManageBilling ? await readCheckoutOptions(transaction, actor.shop.id, configuredCheckout()) : undefined;
      const portal = canManageBilling ? await readPortalOptions(transaction, actor.shop.id) : undefined;
      return { ...usage, canManageBilling, ...(checkout ? { checkout } : {}), ...(portal ? { portal } : {}) };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @Post('checkout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async startCheckout(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    const service = ownerCheckout(actor);
    const { plan, billingEmail, verifyOnly } = checkoutRequest.parse(body);
    return service.begin(actor, plan, billingEmail, verifyOnly);
  }

  @Delete('checkout')
  @Header('Cache-Control', 'no-store')
  async cancelCheckout(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    const service = ownerCheckout(actor);
    const { checkoutId } = z.object({ checkoutId: z.string().uuid() }).strict().parse(body);
    return service.cancel(actor, checkoutId);
  }

  @Post('portal')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async portal(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    const { destination } = z.object({ destination: z.enum(['overview', 'payment']).default('overview') }).strict().parse(body);
    return openPortal(db, actor, destination);
  }
}

@Module({ imports: [IdentityModule], controllers: [BillingController, PaddleWebhookController] })
export class BillingModule {}
