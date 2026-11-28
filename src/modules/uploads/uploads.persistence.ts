import { Inject, Injectable } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { mediaUploads, receipts, recipes } from '../../db/schema/index.js';
import {
  completeDocument,
  presignDocument,
  uploadDocumentBinding,
  mediaUploadServices,
  type MediaUploadDeps,
} from '../../lib/mediaUploads.js';
import { createPresignedDownloadUrl } from '../../lib/storage.js';
import { notFound } from '../../lib/errors.js';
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
  constructor(
    @Inject(UPLOAD_SERVICES)
    private readonly services: UploadServices = defaultUploadServices,
  ) {}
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
    const canViewOrders = hasShopPermission(actor.role, 'orders.view');
    const [upload] = await this.services.db.select({ id: mediaUploads.id }).from(mediaUploads)
      .where(and(
        eq(mediaUploads.shopId, shopId),
        or(
          canViewReceipts ? uploadDocumentBinding.receipt : undefined,
          canViewRecipes ? uploadDocumentBinding.recipe : undefined,
          canViewOrders ? uploadDocumentBinding.order : undefined,
          sql`false`,
        ),
        sql`(${mediaUploads.sources} @> ${JSON.stringify([{ storagePath: path }])}::jsonb
          OR ${mediaUploads.sources} @> ${JSON.stringify([{ preview: { storagePath: path } }])}::jsonb)`,
      )).limit(1);
    if (upload) return this.services.createPresignedDownloadUrl(path);

    if (canViewReceipts) {
      const [receipt] = await this.services.db.select({ id: receipts.id }).from(receipts)
        .where(and(eq(receipts.shopId, shopId), eq(receipts.storagePath, path))).limit(1);
      if (receipt) return this.services.createPresignedDownloadUrl(path);
    }
    if (canViewRecipes) {
      const [recipe] = await this.services.db.select({ id: recipes.id }).from(recipes)
        .where(and(eq(recipes.shopId, shopId), eq(recipes.storagePath, path))).limit(1);
      if (recipe) return this.services.createPresignedDownloadUrl(path);
    }
    throw notFound('File not found');
  }
}
