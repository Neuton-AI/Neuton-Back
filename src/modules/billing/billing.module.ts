import {
  Body,
  ConfigurableModuleBuilder,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Module,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { db } from '../../db/client.js';
import { parseRequest } from '../../http/parse-request.js';
import { dateTimeSchema } from '../../lib/dateTimeSchema.js';
import { AppError, forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ShopGuard } from '../identity/shop.guard.js';
import {
  CheckoutService,
  configuredCheckout,
  readCheckoutOptions,
} from './checkout.js';
import { readDowngradeOptions, scheduleDowngrade } from './downgrade.js';
import { PaddleWebhookController } from './paddleWebhook.controller.js';
import { openPortal, readPortalOptions } from './portal.js';
import { readUpgradeOptions, UpgradeService } from './upgrade.js';
import { readShopUsage } from './usage.persistence.js';

const checkoutRequest = z
  .object({
    plan: z.enum(['solo', 'team']),
    billingEmail: z
      .string()
      .trim()
      .toLowerCase()
      .check(z.email())
      .max(254)
      .optional(),
    verifyOnly: z.boolean().optional(),
  })
  .strict();

function ownerCheckout(actor: ActorContext) {
  if (actor.role !== 'owner')
    throw forbidden('Only a shop owner can manage checkout');
  const config = configuredCheckout();
  if (!config)
    throw new AppError(
      503,
      'BILLING_CHECKOUT_UNAVAILABLE',
      'Checkout is temporarily unavailable.',
    );
  return new CheckoutService(db, config);
}

@Controller('api/v1/billing')
@UseGuards(ShopGuard)
class BillingController {
  @Get('usage')
  @Header('Cache-Control', 'no-store')
  async usage(@CurrentActor() actor: ActorContext) {
    return db.transaction(
      async (transaction) => {
        const now = new Date();
        const usage = await readShopUsage(transaction, actor.shop.id, now);
        const canManageBilling = actor.role === 'owner';
        const checkout = canManageBilling
          ? await readCheckoutOptions(
              transaction,
              actor.shop.id,
              configuredCheckout(),
            )
          : undefined;
        const portal = canManageBilling
          ? await readPortalOptions(transaction, actor.shop.id, now)
          : undefined;
        const upgrade = canManageBilling
          ? await readUpgradeOptions(transaction, actor.shop.id, now)
          : undefined;
        const downgrade = canManageBilling
          ? await readDowngradeOptions(transaction, actor.shop.id, now)
          : undefined;
        return {
          ...usage,
          canManageBilling,
          ...(checkout ? { checkout } : {}),
          ...(portal ? { portal } : {}),
          ...(upgrade ? { upgrade } : {}),
          ...(downgrade ? { downgrade } : {}),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  @Post('checkout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async startCheckout(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    const service = ownerCheckout(actor);
    const { plan, billingEmail, verifyOnly } = parseRequest(
      checkoutRequest,
      body,
    );
    return service.begin(actor, plan, billingEmail, verifyOnly);
  }

  @Delete('checkout')
  @Header('Cache-Control', 'no-store')
  async cancelCheckout(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    const service = ownerCheckout(actor);
    const { checkoutId } = parseRequest(
      z.object({ checkoutId: z.guid() }).strict(),
      body,
    );
    return service.cancel(actor, checkoutId);
  }

  @Post('portal')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async portal(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    const { destination } = parseRequest(
      z
        .object({
          destination: z.enum(['overview', 'payment']).default('overview'),
        })
        .strict(),
      body,
    );
    return openPortal(db, actor, destination);
  }

  @Post('upgrade/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async previewUpgrade(@CurrentActor() actor: ActorContext) {
    return new UpgradeService(db).preview(actor);
  }

  @Post('upgrade')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async confirmUpgrade(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    const { id } = parseRequest(z.object({ id: z.guid() }).strict(), body);
    return new UpgradeService(db).confirm(actor, id);
  }

  @Post('downgrade')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async scheduleSolo(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    const { effectiveAt } = parseRequest(
      z.object({ effectiveAt: dateTimeSchema() }).strict(),
      body,
    );
    return scheduleDowngrade(db, actor, new Date(effectiveAt));
  }
}

export const { ConfigurableModuleClass: BillingModule } =
  new ConfigurableModuleBuilder().build();
Module({
  imports: [IdentityModule],
  controllers: [BillingController, PaddleWebhookController],
})(BillingModule);
