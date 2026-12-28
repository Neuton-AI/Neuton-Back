import { Module } from '@nestjs/common';
import { db } from '../../db/client.js';
import { IdentityModule } from '../identity/identity.module.js';
import { InventoryController } from './inventory.controller.js';
import {
  INVENTORY_DATABASE,
  InventoryPersistence,
} from './inventory.persistence.js';
import { InventoryService } from './inventory.service.js';
@Module({
  imports: [IdentityModule],
  controllers: [InventoryController],
  providers: [
    { provide: INVENTORY_DATABASE, useValue: db },

    InventoryPersistence,
    InventoryService,
  ],
  exports: [InventoryService],
})
export class InventoryModule {}
