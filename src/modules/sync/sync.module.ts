import { Module } from '@nestjs/common';
import { db } from '../../db/client.js';
import { resolveDirectDatabaseUrl } from '../../db/direct-database-url.js';
import { env } from '../../env.js';
import { IdentityModule } from '../identity/identity.module.js';
import { PostgresSyncEvents } from './postgres-sync-events.js';
import { SyncController } from './sync.controller.js';
import { SYNC_DATABASE, SyncPersistence } from './sync.persistence.js';
import { SyncService } from './sync.service.js';
import { SyncEventsController } from './sync-events.controller.js';
import { SyncEventSource, SyncEvents } from './sync-events.js';
@Module({
  imports: [IdentityModule],
  controllers: [SyncController, SyncEventsController],
  providers: [
    SyncService,
    SyncPersistence,
    SyncEvents,
    {
      provide: SyncEventSource,
      inject: [SyncEvents],
      useFactory: (events: SyncEvents) =>
        new PostgresSyncEvents(
          resolveDirectDatabaseUrl(env.DIRECT_DATABASE_URL),
          events,
        ),
    },
    { provide: SYNC_DATABASE, useValue: db },
  ],
  exports: [SyncService, SyncEvents],
})
export class SyncModule {}
