import { SyncModule } from '../../src/modules/sync/sync.module.js';
import { SYNC_DATABASE } from '../../src/modules/sync/sync.persistence.js';
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { mediaJobId } from '../../src/lib/queue.js';
import type { ShopRole } from '../../src/modules/identity/contracts.js';
import { IdentityModule } from '../../src/modules/identity/identity.module.js';
import { ReceiptsController } from '../../src/modules/receipts/receipts.controller.js';
import {
  RECEIPTS_DATABASE,
  ReceiptsPersistence,
} from '../../src/modules/receipts/receipts.persistence.js';
import { ReceiptsService } from '../../src/modules/receipts/receipts.service.js';
import { UploadsController } from '../../src/modules/uploads/uploads.controller.js';
import {
  UPLOAD_SERVICES,
  type UploadServices,
  UploadsPersistence,
} from '../../src/modules/uploads/uploads.persistence.js';
import { UploadsService } from '../../src/modules/uploads/uploads.service.js';
import { testApplication } from './httpClient.js';
import { SHOP_ID, TEST_SHOP, USER_ID } from './receiptsApp.js';

export { SHOP_ID, USER_ID };
export async function buildNestPhase2App(
  database: object,
  role: ShopRole = 'owner',
) {
  const dispatched: unknown[] = [];
  const services: Omit<UploadServices, 'db'> & { db: object } = {
    db: database,
    createPresignedUploadUrl: () =>
      Promise.resolve('https://storage.test/upload'),
    getObjectMetadata: () =>
      Promise.resolve({ byteSize: 8, contentType: 'image/jpeg' }),
    enqueueMediaJob: (data) => {
      dispatched.push(data);
      return Promise.resolve({
        queued: true,
        jobId: mediaJobId(data.uploadId, data.quotaLeaseToken),
      });
    },
    createPresignedDownloadUrl: () =>
      Promise.resolve('https://storage.test/download'),
  };
  @Module({
    imports: [
      SyncModule,
      IdentityModule.register({
        sessionVerifier: {
          verify: () => Promise.resolve({ id: USER_ID, email: null }),
        },
        repository: {
          findMembership: (_userId: string, shopId: string) =>
            Promise.resolve(shopId === SHOP_ID ? { shopId, role } : null),
          findShop: () => Promise.resolve(TEST_SHOP),
          findProfile: () => Promise.resolve(null),
        },
      }),
    ],
    controllers: [ReceiptsController, UploadsController],
    providers: [
      { provide: RECEIPTS_DATABASE, useValue: database },
      ReceiptsPersistence,
      ReceiptsService,
      { provide: UPLOAD_SERVICES, useValue: services },
      UploadsPersistence,
      UploadsService,
    ],
  })
  class TestPhase2Module {
    readonly marker = true;
  }
  const app = await testApplication(
    TestPhase2Module,
    [[SYNC_DATABASE, database]],
    {
      origins: [],
      bodyLimit: 100000,
      rateLimit: { max: 1000, windowMs: 60000 },
    },
  );
  return { app, dispatched, close: () => app.close() };
}
