import { Module } from '@nestjs/common';
import { db } from '../../db/client.js';
import {
  createActionRateLimiter,
  TEAM_INVITE_LIMITER,
} from '../../lib/rateLimiter.js';
import { IdentityModule } from '../identity/identity.module.js';
import { SyncModule } from '../sync/sync.module.js';
import {
  ShopInvitationsController,
  ShopTeamController,
} from './shop-team.controller.js';
import { ShopTeamService } from './shop-team.service.js';
import { ShopsController } from './shops.controller.js';
import { SHOPS_DATABASE, ShopsPersistence } from './shops.persistence.js';
import { ShopsService } from './shops.service.js';
@Module({
  imports: [IdentityModule, SyncModule],
  controllers: [ShopsController, ShopTeamController, ShopInvitationsController],
  providers: [
    ShopsService,
    ShopTeamService,
    ShopsPersistence,
    { provide: SHOPS_DATABASE, useValue: db },
    {
      provide: TEAM_INVITE_LIMITER,
      useFactory: () =>
        createActionRateLimiter({ namespace: 'shop-team-invites' }),
    },
  ],
  exports: [ShopsService],
})
export class ShopsModule {}
