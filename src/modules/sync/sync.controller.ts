import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { changesSchema } from './contracts.js';
import { SyncService } from './sync.service.js';
@Controller('api/v1/sync')
@UseGuards(ShopGuard)
export class SyncController {
  private readonly sync: SyncService;

  constructor(@Inject(SyncService) sync: SyncService) {
    this.sync = sync;
  }
  @Post('changes') @HttpCode(200) changes(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    return this.sync.changes(actor, changesSchema.parse(body));
  }
}
