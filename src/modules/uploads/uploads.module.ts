import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { UploadsController } from './uploads.controller.js';
import {
  defaultUploadServices,
  UPLOAD_SERVICES,
  UploadsPersistence,
} from './uploads.persistence.js';
import { UploadsService } from './uploads.service.js';
@Module({
  imports: [IdentityModule],
  controllers: [UploadsController],
  providers: [
    { provide: UPLOAD_SERVICES, useValue: defaultUploadServices },
    UploadsPersistence,
    UploadsService,
  ],
  exports: [UploadsService],
})
export class UploadsModule {}
