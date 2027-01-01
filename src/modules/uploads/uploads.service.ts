import { Inject, Injectable } from '@nestjs/common';
import { setUploadCompletion } from '../../http/request-context.js';
import { forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import type {
  CompletedDocumentDto,
  DownloadDisposition,
  PresignedDocumentDto,
} from './contracts.js';
import { UploadsPersistence } from './uploads.persistence.js';
@Injectable()
export class UploadsService {
  private readonly persistence: UploadsPersistence;

  constructor(@Inject(UploadsPersistence) persistence: UploadsPersistence) {
    this.persistence = persistence;
  }
  async presign(
    actor: ActorContext,
    body: unknown,
  ): Promise<PresignedDocumentDto> {
    const result = await this.persistence.presign({
      body,
      role: actor.role,
      shopId: actor.shop.id,
      userId: actor.user.id,
      currency: actor.shop.currency,
    });
    return {
      uploadId: result.uploadId,
      receiptId: result.receiptId,
      recipeId: result.recipeId,
      sources: result.sources.map((source) => ({
        sourceId: source.sourceId,
        storagePath: source.storagePath,
        contentType: source.contentType,
        originalFilename: source.originalFilename,
        byteSize: source.byteSize,
        uploadUrl: source.uploadUrl,
      })),
      method: result.method,
      expiresIn: result.expiresIn,
    };
  }
  async complete(
    actor: ActorContext,
    body: unknown,
  ): Promise<CompletedDocumentDto> {
    const result = await this.persistence.complete({
      body,
      role: actor.role,
      shopId: actor.shop.id,
    });
    setUploadCompletion(actor, {
      uploadId: result.uploadId,
      receiptId: result.receiptId,
      recipeId: result.recipeId,
      queued: result.queued,
      dispatchOutcome: result.dispatchOutcome,
    });
    return {
      uploadId: result.uploadId,
      receiptId: result.receiptId,
      recipeId: result.recipeId,
      queued: result.queued,
      ...('reason' in result && result.reason ? { reason: result.reason } : {}),
    };
  }
  async download(
    actor: ActorContext,
    path: string,
    disposition: DownloadDisposition = 'inline',
  ): Promise<{ url: string; expiresIn: number }> {
    if (!path.startsWith(`${actor.shop.id}/`)) {
      throw forbidden('That file does not belong to this shop');
    }
    return {
      url: await this.persistence.download(actor, path, disposition),
      expiresIn: 3600,
    };
  }
}
