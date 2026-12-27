import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { type Database, db } from '../../db/client.js';
import {
  type RecipePhoto,
  recipePhotos,
  recipes,
} from '../../db/schema/index.js';
import type { ReadDatabase, TransactionalDatabase } from '../../db/types.js';
import { env } from '../../env.js';
import {
  AppError,
  badRequest,
  conflict,
  notFound,
  tooLarge,
} from '../../lib/errors.js';
import { normalizeRecipePhoto } from '../../lib/recipePhotoImage.js';
import {
  buildRecipePhotoRenditionPath,
  buildRecipePhotoStagingPath,
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
  getObjectBytes,
  getObjectMetadata,
  putPreviewBytes,
  type RecipePhotoContentType,
} from '../../lib/storage.js';
import { scheduleObjectDeletions } from '../../lib/storageCleanup.js';
import { uploadPolicy } from '../../lib/uploadPolicy.js';
import {
  isRecipePhotoContentType,
  type PresignedRecipePhotoDto,
  type RecipeGalleryPatchInput,
  type RecipePhotoDto,
  type RecipePhotoPresignInput,
  type StagedRecipePhotoDto,
} from './recipe-photos.contracts.js';

export const RECIPE_PHOTO_DATABASE = Symbol('RECIPE_PHOTO_DATABASE');
export const RECIPE_PHOTO_STORAGE = Symbol('RECIPE_PHOTO_STORAGE');
export const RECIPE_PHOTO_CLOCK = Symbol('RECIPE_PHOTO_CLOCK');

export const STAGED_PHOTO_TTL_MS = 24 * 60 * 60 * 1000;

export interface RecipePhotoStorageDeps {
  createPresignedUploadUrl: typeof createPresignedUploadUrl;
  createPresignedDownloadUrl: typeof createPresignedDownloadUrl;
  getObjectMetadata: typeof getObjectMetadata;
  getObjectBytes: typeof getObjectBytes;
  putPreviewBytes: typeof putPreviewBytes;
}

export const defaultRecipePhotoStorage: RecipePhotoStorageDeps = {
  createPresignedUploadUrl,
  createPresignedDownloadUrl,
  getObjectMetadata,
  getObjectBytes,
  putPreviewBytes,
};

export function mapCommittedRecipePhoto(photo: RecipePhoto): RecipePhotoDto {
  if (
    photo.status !== 'committed' ||
    !photo.storagePath ||
    photo.position === null ||
    photo.width === null ||
    photo.height === null ||
    photo.byteSize === null
  ) {
    throw new Error(`Recipe photo ${photo.id} is missing committed metadata`);
  }
  return {
    id: photo.id,
    contentType: 'image/webp',
    width: photo.width,
    height: photo.height,
    byteSize: photo.byteSize,
    position: photo.position,
    createdAt: photo.createdAt.toISOString(),
  };
}

export function resolvePreviewPhotoId(
  photos: readonly Pick<RecipePhotoDto, 'id'>[],
  requestedPreviewId: string | null | undefined,
): string | null {
  const [first] = photos;
  if (!first) return null;
  if (
    requestedPreviewId &&
    photos.some((photo) => photo.id === requestedPreviewId)
  ) {
    return requestedPreviewId;
  }
  return first.id;
}

export async function readCommittedRecipePhotos(
  database: ReadDatabase,
  shopId: string,
  recipeIds: readonly string[],
): Promise<Map<string, RecipePhotoDto[]>> {
  const byRecipe = new Map<string, RecipePhotoDto[]>();
  if (!recipeIds.length) return byRecipe;
  const rows = await database
    .select()
    .from(recipePhotos)
    .where(
      and(
        eq(recipePhotos.shopId, shopId),
        inArray(recipePhotos.recipeId, [...recipeIds]),
        eq(recipePhotos.status, 'committed'),
      ),
    )
    .orderBy(
      asc(recipePhotos.recipeId),
      asc(recipePhotos.position),
      asc(recipePhotos.createdAt),
    );

  for (const row of rows) {
    const list = byRecipe.get(row.recipeId) ?? [];
    list.push(mapCommittedRecipePhoto(row));
    byRecipe.set(row.recipeId, list);
  }
  return byRecipe;
}

async function loadReadyStagedPhotos(
  tx: TransactionalDatabase,
  shopId: string,
  recipeId: string,
  newAddIds: readonly string[],
): Promise<Map<string, RecipePhoto>> {
  const stagedById = new Map<string, RecipePhoto>();
  if (!newAddIds.length) {
    return stagedById;
  }
  const stagedRows = await tx
    .select()
    .from(recipePhotos)
    .where(
      and(
        eq(recipePhotos.shopId, shopId),
        eq(recipePhotos.recipeId, recipeId),
        inArray(recipePhotos.id, [...newAddIds]),
      ),
    )
    .for('update');

  for (const row of stagedRows) {
    stagedById.set(row.id, row);
  }
  for (const id of newAddIds) {
    const staged = stagedById.get(id);
    if (!staged || staged.status !== 'ready' || !staged.storagePath) {
      throw badRequest(
        'One or more photos have not finished staging for this recipe.',
        { photoId: id },
      );
    }
  }
  return stagedById;
}

export async function applyRecipeGalleryChange(
  tx: TransactionalDatabase,
  input: {
    shopId: string;
    recipeId: string;
    currentPreviewPhotoId: string | null;
    gallery: RecipeGalleryPatchInput;
    traceId: string;
  },
): Promise<{ photos: RecipePhotoDto[]; previewPhotoId: string | null }> {
  const uniqueAddIds = [...new Set(input.gallery.addPhotoIds)];
  const uniqueRemoveIds = [...new Set(input.gallery.removePhotoIds)];
  const removeSet = new Set(uniqueRemoveIds);

  if (uniqueAddIds.some((id) => removeSet.has(id))) {
    throw badRequest('A photo cannot be added and removed in the same save.');
  }

  const committedRows = await tx
    .select()
    .from(recipePhotos)
    .where(
      and(
        eq(recipePhotos.shopId, input.shopId),
        eq(recipePhotos.recipeId, input.recipeId),
        eq(recipePhotos.status, 'committed'),
      ),
    )
    .orderBy(asc(recipePhotos.position), asc(recipePhotos.createdAt))
    .for('update');

  const committedById = new Map(committedRows.map((row) => [row.id, row]));
  const removedRows = committedRows.filter((row) => removeSet.has(row.id));
  const keptRows = committedRows.filter((row) => !removeSet.has(row.id));

  const newAddIds = uniqueAddIds.filter((id) => !committedById.has(id));
  const stagedById = await loadReadyStagedPhotos(
    tx,
    input.shopId,
    input.recipeId,
    newAddIds,
  );

  const resultingCount = keptRows.length + newAddIds.length;
  if (resultingCount > uploadPolicy.maxFiles) {
    throw new AppError(
      409,
      'RECIPE_GALLERY_FULL',
      `A recipe can have at most ${uploadPolicy.maxFiles} photos. Remove a photo before adding another.`,
      {
        maxFiles: uploadPolicy.maxFiles,
        currentCount: committedRows.length,
        resultingCount,
      },
    );
  }

  const orderedIds = [...keptRows.map((row) => row.id), ...newAddIds];
  if (
    input.gallery.previewPhotoId !== undefined &&
    input.gallery.previewPhotoId !== null &&
    !orderedIds.includes(input.gallery.previewPhotoId)
  ) {
    throw badRequest(
      'The selected preview photo must belong to the resulting gallery.',
    );
  }

  if (removedRows.length) {
    const removedIds = removedRows.map((row) => row.id);
    await tx
      .delete(recipePhotos)
      .where(
        and(
          eq(recipePhotos.shopId, input.shopId),
          eq(recipePhotos.recipeId, input.recipeId),
          inArray(recipePhotos.id, removedIds),
        ),
      );
    await scheduleObjectDeletions(tx, {
      shopId: input.shopId,
      traceId: input.traceId,
      paths: removedRows.flatMap((row) => [
        row.storagePath,
        row.rawStoragePath,
      ]),
    });
  }

  const now = new Date();
  for (const [index, row] of keptRows.entries()) {
    if (row.position !== index) {
      await tx
        .update(recipePhotos)
        .set({ position: index, updatedAt: now })
        .where(
          and(
            eq(recipePhotos.id, row.id),
            eq(recipePhotos.shopId, input.shopId),
          ),
        );
    }
  }

  for (const [offset, photoId] of newAddIds.entries()) {
    const position = keptRows.length + offset;
    const staged = stagedById.get(photoId);
    if (!staged) {
      throw badRequest(
        'One or more photos have not finished staging for this recipe.',
        { photoId },
      );
    }
    await tx
      .update(recipePhotos)
      .set({
        status: 'committed',
        position,
        expiresAt: null,
        committedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(recipePhotos.id, staged.id),
          eq(recipePhotos.shopId, input.shopId),
        ),
      );
  }

  const updatedRows = await tx
    .select()
    .from(recipePhotos)
    .where(
      and(
        eq(recipePhotos.shopId, input.shopId),
        eq(recipePhotos.recipeId, input.recipeId),
        eq(recipePhotos.status, 'committed'),
      ),
    )
    .orderBy(asc(recipePhotos.position), asc(recipePhotos.createdAt));

  const photos = updatedRows.map(mapCommittedRecipePhoto);
  const candidatePreview =
    input.gallery.previewPhotoId !== undefined
      ? input.gallery.previewPhotoId
      : input.currentPreviewPhotoId;
  const previewPhotoId = resolvePreviewPhotoId(photos, candidatePreview);

  return { photos, previewPhotoId };
}

export async function expireStagedRecipePhotos(
  database: Database,
  options: { now?: Date; traceId?: string; limit?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const traceId = options.traceId ?? 'recipe-photo-expiry';
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));

  return database.transaction(async (tx) => {
    const expired = await tx
      .select({
        id: recipePhotos.id,
        shopId: recipePhotos.shopId,
        rawStoragePath: recipePhotos.rawStoragePath,
        storagePath: recipePhotos.storagePath,
      })
      .from(recipePhotos)
      .where(
        and(
          inArray(recipePhotos.status, ['uploading', 'ready']),
          lte(recipePhotos.expiresAt, now),
        ),
      )
      .orderBy(asc(recipePhotos.expiresAt))
      .limit(limit)
      .for('update', { skipLocked: true });

    if (!expired.length) return 0;

    const pathsByShop = new Map<string, string[]>();
    for (const row of expired) {
      const list = pathsByShop.get(row.shopId) ?? [];
      if (row.rawStoragePath) list.push(row.rawStoragePath);
      if (row.storagePath) list.push(row.storagePath);
      pathsByShop.set(row.shopId, list);
    }

    for (const [shopId, paths] of pathsByShop) {
      await scheduleObjectDeletions(tx, { shopId, traceId, paths });
    }

    await tx.delete(recipePhotos).where(
      inArray(
        recipePhotos.id,
        expired.map((row) => row.id),
      ),
    );

    return expired.length;
  });
}

function validatePresignInput(
  input: RecipePhotoPresignInput,
): RecipePhotoContentType {
  if (input.byteSize <= 0) {
    throw badRequest('Choose a non-empty photo.');
  }
  if (
    input.byteSize > Math.min(uploadPolicy.maxFileBytes, env.MAX_UPLOAD_BYTES)
  ) {
    throw tooLarge(
      `Choose a photo no larger than ${uploadPolicy.maxFileBytes / (1024 * 1024)} MiB.`,
    );
  }
  if (!isRecipePhotoContentType(input.contentType)) {
    throw badRequest('Choose a JPEG, PNG, WebP, or HEIC photo.');
  }
  return input.contentType;
}

function requireStagedPhotoMetrics(photo: RecipePhoto): {
  width: number;
  height: number;
  byteSize: number;
} {
  if (
    photo.width === null ||
    photo.height === null ||
    photo.byteSize === null
  ) {
    throw new Error('Staged recipe photo is missing normalized dimensions');
  }
  return {
    width: photo.width,
    height: photo.height,
    byteSize: photo.byteSize,
  };
}

@Injectable()
export class RecipePhotosPersistence {
  readonly database: Database;
  private readonly storage: RecipePhotoStorageDeps;
  private readonly now: () => Date;

  constructor(
    @Inject(RECIPE_PHOTO_DATABASE)
    database: Database = db,
    @Optional()
    @Inject(RECIPE_PHOTO_STORAGE)
    storage: RecipePhotoStorageDeps = defaultRecipePhotoStorage,
    @Optional()
    @Inject(RECIPE_PHOTO_CLOCK)
    now: () => Date = () => new Date(),
  ) {
    this.database = database;
    this.storage = storage;
    this.now = now;
  }

  async presign(input: {
    shopId: string;
    recipeId: string;
    userId: string;
    traceId: string;
    body: RecipePhotoPresignInput;
  }): Promise<PresignedRecipePhotoDto> {
    const contentType = validatePresignInput(input.body);
    const expiresAt = new Date(this.now().getTime() + STAGED_PHOTO_TTL_MS);

    const record = await this.database.transaction(async (tx) => {
      const [recipe] = await tx
        .select({ id: recipes.id })
        .from(recipes)
        .where(
          and(eq(recipes.id, input.recipeId), eq(recipes.shopId, input.shopId)),
        )
        .limit(1);
      if (!recipe) throw notFound('Recipe not found');

      const [existing] = await tx
        .select()
        .from(recipePhotos)
        .where(eq(recipePhotos.id, input.body.photoId))
        .for('update')
        .limit(1);

      if (existing) {
        if (
          existing.shopId !== input.shopId ||
          existing.recipeId !== input.recipeId
        ) {
          throw conflict('This photo ID is not available for this recipe.');
        }
        if (existing.status === 'committed') {
          return { kind: 'committed' as const, row: existing };
        }
        if (existing.status === 'ready') {
          const [refreshed] = await tx
            .update(recipePhotos)
            .set({ expiresAt, updatedAt: this.now() })
            .where(eq(recipePhotos.id, existing.id))
            .returning();
          return { kind: 'ready' as const, row: refreshed ?? existing };
        }
        const sameSpec =
          existing.rawContentType === contentType &&
          existing.rawByteSize === input.body.byteSize &&
          existing.rawStoragePath !== null;
        if (sameSpec && existing.rawStoragePath) {
          const [refreshed] = await tx
            .update(recipePhotos)
            .set({
              originalFilename:
                input.body.originalFilename ?? existing.originalFilename,
              expiresAt,
              updatedAt: this.now(),
            })
            .where(eq(recipePhotos.id, existing.id))
            .returning();
          return { kind: 'uploading' as const, row: refreshed ?? existing };
        }
        const nextRawPath = buildRecipePhotoStagingPath({
          shopId: input.shopId,
          recipeId: input.recipeId,
          photoId: input.body.photoId,
          contentType,
        });
        if (existing.rawStoragePath) {
          await scheduleObjectDeletions(tx, {
            shopId: input.shopId,
            traceId: input.traceId,
            paths: [existing.rawStoragePath],
          });
        }
        const [updated] = await tx
          .update(recipePhotos)
          .set({
            rawStoragePath: nextRawPath,
            rawContentType: contentType,
            rawByteSize: input.body.byteSize,
            originalFilename: input.body.originalFilename ?? null,
            expiresAt,
            updatedAt: this.now(),
          })
          .where(eq(recipePhotos.id, existing.id))
          .returning();
        return { kind: 'uploading' as const, row: updated ?? existing };
      }

      const rawStoragePath = buildRecipePhotoStagingPath({
        shopId: input.shopId,
        recipeId: input.recipeId,
        photoId: input.body.photoId,
        contentType,
      });
      const [created] = await tx
        .insert(recipePhotos)
        .values({
          id: input.body.photoId,
          shopId: input.shopId,
          recipeId: input.recipeId,
          uploadedBy: input.userId,
          status: 'uploading',
          rawStoragePath,
          rawContentType: contentType,
          rawByteSize: input.body.byteSize,
          originalFilename: input.body.originalFilename ?? null,
          expiresAt,
        })
        .returning();
      if (!created) throw new Error('Recipe photo insert returned no row');
      return { kind: 'uploading' as const, row: created };
    });

    if (record.kind === 'committed' || record.kind === 'ready') {
      return {
        photoId: record.row.id,
        status: record.kind,
        contentType: 'image/webp',
        width: record.row.width ?? undefined,
        height: record.row.height ?? undefined,
        byteSize: record.row.byteSize ?? undefined,
      };
    }

    const rawStoragePath = record.row.rawStoragePath;
    if (!rawStoragePath) {
      throw new Error('Uploading recipe photo is missing raw storage path');
    }
    const uploadUrl = await this.storage.createPresignedUploadUrl(
      rawStoragePath,
      record.row.rawContentType,
    );
    return {
      photoId: record.row.id,
      status: 'uploading',
      uploadUrl,
      method: 'PUT',
      expiresIn: env.UPLOAD_URL_TTL_SECONDS,
    };
  }

  async stage(input: {
    shopId: string;
    recipeId: string;
    photoId: string;
    traceId: string;
  }): Promise<StagedRecipePhotoDto> {
    const [existing] = await this.database
      .select()
      .from(recipePhotos)
      .where(
        and(
          eq(recipePhotos.id, input.photoId),
          eq(recipePhotos.shopId, input.shopId),
          eq(recipePhotos.recipeId, input.recipeId),
        ),
      )
      .limit(1);

    if (!existing) throw notFound('Staged photo not found');

    if (existing.status === 'committed') {
      const metrics = requireStagedPhotoMetrics(existing);
      return {
        photoId: existing.id,
        status: 'committed',
        contentType: 'image/webp',
        ...metrics,
      };
    }

    if (existing.status === 'ready') {
      const expiresAt = new Date(this.now().getTime() + STAGED_PHOTO_TTL_MS);
      await this.database
        .update(recipePhotos)
        .set({ expiresAt, updatedAt: this.now() })
        .where(
          and(
            eq(recipePhotos.id, existing.id),
            eq(recipePhotos.status, 'ready'),
          ),
        );
      const metrics = requireStagedPhotoMetrics(existing);
      return {
        photoId: existing.id,
        status: 'ready',
        contentType: 'image/webp',
        ...metrics,
      };
    }

    const rawPath = existing.rawStoragePath;
    if (!rawPath || !rawPath.startsWith(`${input.shopId}/`)) {
      throw notFound('Staged photo not found');
    }

    let metadata: Awaited<ReturnType<typeof getObjectMetadata>>;
    try {
      metadata = await this.storage.getObjectMetadata(rawPath);
    } catch {
      throw badRequest('Photo upload has not completed yet.', {
        photoId: existing.id,
      });
    }

    const discardFailedUpload = async () => {
      await this.database.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(recipePhotos)
          .where(
            and(
              eq(recipePhotos.id, existing.id),
              eq(recipePhotos.shopId, input.shopId),
              eq(recipePhotos.status, 'uploading'),
            ),
          )
          .for('update')
          .limit(1);
        if (!locked) return;
        await scheduleObjectDeletions(tx, {
          shopId: input.shopId,
          traceId: input.traceId,
          paths: [locked.rawStoragePath],
        });
        await tx.delete(recipePhotos).where(eq(recipePhotos.id, locked.id));
      });
    };

    if (metadata.byteSize <= 0) {
      await discardFailedUpload();
      throw badRequest('Choose a non-empty photo.');
    }
    if (
      metadata.byteSize >
      Math.min(uploadPolicy.maxFileBytes, env.MAX_UPLOAD_BYTES)
    ) {
      await discardFailedUpload();
      throw tooLarge(
        `Choose a photo no larger than ${uploadPolicy.maxFileBytes / (1024 * 1024)} MiB.`,
      );
    }
    if (metadata.byteSize !== existing.rawByteSize) {
      await discardFailedUpload();
      throw badRequest(
        'Uploaded photo size does not match the requested upload.',
      );
    }
    if (
      metadata.contentType &&
      metadata.contentType !== existing.rawContentType
    ) {
      await discardFailedUpload();
      throw badRequest(
        'Uploaded photo type does not match the requested upload.',
      );
    }

    let normalized: Awaited<ReturnType<typeof normalizeRecipePhoto>>;
    try {
      const rawBytes = await this.storage.getObjectBytes(
        rawPath,
        uploadPolicy.maxFileBytes,
      );
      normalized = await normalizeRecipePhoto(
        rawBytes,
        existing.rawContentType,
      );
    } catch (error) {
      await discardFailedUpload();
      if (error instanceof AppError) throw error;
      throw badRequest(
        'This photo could not be read. Choose an uncorrupted JPEG, PNG, WebP, or HEIC photo.',
      );
    }

    const renditionPath = buildRecipePhotoRenditionPath({
      shopId: input.shopId,
      recipeId: input.recipeId,
      photoId: existing.id,
    });
    await this.storage.putPreviewBytes(renditionPath, normalized.bytes);

    const expiresAt = new Date(this.now().getTime() + STAGED_PHOTO_TTL_MS);
    const saved = await this.database.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(recipePhotos)
        .where(
          and(
            eq(recipePhotos.id, existing.id),
            eq(recipePhotos.shopId, input.shopId),
            eq(recipePhotos.recipeId, input.recipeId),
          ),
        )
        .for('update')
        .limit(1);

      if (!locked) {
        await scheduleObjectDeletions(tx, {
          shopId: input.shopId,
          traceId: input.traceId,
          paths: [rawPath, renditionPath],
        });
        throw notFound('Staged photo not found');
      }

      if (locked.status === 'committed' || locked.status === 'ready') {
        if (locked.rawStoragePath) {
          await scheduleObjectDeletions(tx, {
            shopId: input.shopId,
            traceId: input.traceId,
            paths: [locked.rawStoragePath],
          });
        }
        return locked;
      }

      const [updated] = await tx
        .update(recipePhotos)
        .set({
          status: 'ready',
          rawStoragePath: null,
          storagePath: renditionPath,
          contentType: normalized.contentType,
          byteSize: normalized.bytes.byteLength,
          width: normalized.width,
          height: normalized.height,
          expiresAt,
          updatedAt: this.now(),
        })
        .where(eq(recipePhotos.id, locked.id))
        .returning();

      await scheduleObjectDeletions(tx, {
        shopId: input.shopId,
        traceId: input.traceId,
        paths: [rawPath],
      });

      if (!updated) {
        throw new Error('Staged recipe photo update returned no row');
      }
      return updated;
    });

    const metrics = requireStagedPhotoMetrics(saved);
    return {
      photoId: saved.id,
      status: saved.status === 'committed' ? 'committed' : 'ready',
      contentType: 'image/webp',
      ...metrics,
    };
  }

  async downloadUrl(input: {
    shopId: string;
    recipeId: string;
    photoId: string;
  }): Promise<{ url: string; expiresIn: number }> {
    const [photo] = await this.database
      .select({ storagePath: recipePhotos.storagePath })
      .from(recipePhotos)
      .where(
        and(
          eq(recipePhotos.id, input.photoId),
          eq(recipePhotos.shopId, input.shopId),
          eq(recipePhotos.recipeId, input.recipeId),
          eq(recipePhotos.status, 'committed'),
          sql`${recipePhotos.storagePath} IS NOT NULL`,
        ),
      )
      .limit(1);

    if (
      !photo?.storagePath ||
      !photo.storagePath.startsWith(`${input.shopId}/`)
    ) {
      throw notFound('Photo not found');
    }

    return {
      url: await this.storage.createPresignedDownloadUrl(photo.storagePath),
      expiresIn: 3600,
    };
  }
}
