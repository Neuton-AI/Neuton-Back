import { Inject, Injectable } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { mediaUploads } from '../../db/schema/index.js';
import { notFound } from '../../lib/errors.js';
import {
  completeDocument,
  type MediaUploadDeps,
  mediaUploadServices,
  presignDocument,
  uploadDocumentBinding,
} from '../../lib/mediaUploads.js';
import { createPresignedDownloadUrl } from '../../lib/storage.js';
import { hasShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
export const UPLOAD_SERVICES = Symbol('UPLOAD_SERVICES');
export interface UploadServices extends MediaUploadDeps {
  createPresignedDownloadUrl: typeof createPresignedDownloadUrl;
}
export const defaultUploadServices: UploadServices = {
  db,
  ...mediaUploadServices,
  createPresignedDownloadUrl,
};
@Injectable()
export class UploadsPersistence {
  private readonly services: UploadServices;

  constructor(
    @Inject(UPLOAD_SERVICES) services: UploadServices = defaultUploadServices,
  ) {
    this.services = services;
  }
  presign(input: Parameters<typeof presignDocument>[1]) {
    return presignDocument(this.services, input);
  }
  complete(input: Parameters<typeof completeDocument>[1]) {
    return completeDocument(this.services, input);
  }
  async download(actor: ActorContext, path: string) {
    const shopId = actor.shop.id;
    const canViewReceipts = hasShopPermission(actor.role, 'receipts.view');
    const canViewRecipes = hasShopPermission(actor.role, 'recipes.view');
    const [upload] = await this.services.db
      .select({ id: mediaUploads.id })
      .from(mediaUploads)
      .where(
        and(
          eq(mediaUploads.shopId, shopId),
          or(
            canViewReceipts ? uploadDocumentBinding.receipt : undefined,
            canViewRecipes ? uploadDocumentBinding.recipe : undefined,
            sql`false`,
          ),
          sql`(${mediaUploads.sources} @> ${JSON.stringify([{ storagePath: path }])}::jsonb
          OR ${mediaUploads.sources} @> ${JSON.stringify([{ preview: { storagePath: path } }])}::jsonb)`,
        ),
      )
      .limit(1);
    if (!upload) throw notFound('File not found');
    return this.services.createPresignedDownloadUrl(path);
  }
}
