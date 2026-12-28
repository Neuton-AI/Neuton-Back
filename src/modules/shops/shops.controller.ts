import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { parseRequest } from '../../http/parse-request.js';
import type { HttpRequest } from '../../http/request-context.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import {
  CurrentSession,
  type SessionActor,
  SessionGuard,
} from '../identity/session.guard.js';
import { setSessionCookie } from '../identity/session-http.js';
import { platformFromUserAgent } from '../identity/session-platform.js';
import { ShopGuard } from '../identity/shop.guard.js';
import {
  createShopSchema,
  deleteShopSchema,
  passwordSchema,
  shopSettingsSchema,
  updateProfileSchema,
} from './contracts.js';
import { ShopsService } from './shops.service.js';
@Controller('api/v1')
export class ShopsController {
  private readonly shops: ShopsService;

  constructor(@Inject(ShopsService) shops: ShopsService) {
    this.shops = shops;
  }
  @Get('session')
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionGuard)
  session(@CurrentSession() actor: SessionActor) {
    return this.shops.session(actor);
  }
  @Delete('shops/:shopId')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @UseGuards(SessionGuard)
  remove(
    @CurrentSession() actor: SessionActor,
    @Param('shopId') shopId: string,
    @Body() body: unknown,
  ) {
    return this.shops.remove(
      actor,
      shopId,
      parseRequest(deleteShopSchema, body),
    );
  }
  @Post('shops') @UseGuards(SessionGuard) create(
    @CurrentSession() actor: SessionActor,
    @Body() body: unknown,
  ) {
    return this.shops.create(actor, parseRequest(createShopSchema, body));
  }
  @Get('shop') @Header('Cache-Control', 'no-store') @UseGuards(ShopGuard) find(
    @CurrentActor() actor: ActorContext,
  ) {
    return this.shops.find(actor);
  }
  @Patch('shop')
  @Header('Cache-Control', 'no-store')
  @UseGuards(ShopGuard)
  update(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    return this.shops.update(actor, parseRequest(shopSettingsSchema, body));
  }
  @Get('profile') @UseGuards(SessionGuard) profile(
    @CurrentSession() actor: SessionActor,
  ) {
    return this.shops.profile(actor);
  }
  @Patch('profile') @UseGuards(SessionGuard) updateProfile(
    @CurrentSession() actor: SessionActor,
    @Body() body: unknown,
  ) {
    return this.shops.updateProfile(
      actor,
      parseRequest(updateProfileSchema, body),
    );
  }
  @Post('profile/password')
  @HttpCode(200)
  @UseGuards(SessionGuard)
  async password(
    @CurrentSession() actor: SessionActor,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { secret, session } = await this.shops.password(
      actor,
      parseRequest(passwordSchema, body),
      platformFromUserAgent(request.headers['user-agent']),
    );
    setSessionCookie(response, secret, session);
    request.log.info(
      {
        event: 'session_replaced',
        userId: session.userId,
        sessionId: session.id,
      },
      'Password changed and sessions revoked',
    );
    return { ok: true };
  }
}
