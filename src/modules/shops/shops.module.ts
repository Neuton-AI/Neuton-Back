import { Module } from '@nestjs/common';
import { db } from '../../db/client.js';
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
  ],
  exports: [ShopsService],
})
export class ShopsModule {}
