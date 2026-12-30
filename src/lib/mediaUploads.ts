import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { MEDIA_KINDS } from '../db/schema/enums.js';
import {
  mediaUploads,
  receipts,
  recipes,
  type UploadSource,
} from '../db/schema/index.js';
import { env } from '../env.js';
import { parseRequest } from '../http/parse-request.js';
import {
  refreshUploadHold,
  reserveUploadCapacity,
} from '../modules/billing/quota.persistence.js';
import {
  requireShopPermission,
  type ShopPermission,
} from '../modules/identity/authorization.js';
import type { ShopRole } from '../modules/identity/contracts.js';
import { badRequest, conflict, notFound, tooLarge } from './errors.js';
import { enqueueMediaJob } from './queue.js';
import { htmlFree } from './safeText.js';
import {
  assertContentType,
  buildStoragePath,
  createPresignedUploadUrl,
  getObjectMetadata,
} from './storage.js';
import { uploadPolicy } from './uploadPolicy.js';

const MAX_DOCUMENT_SOURCES = uploadPolicy.maxFiles;
export const MAX_SOURCE_BYTES = uploadPolicy.maxFileBytes;
const MAX_DOCUMENT_BYTES = MAX_SOURCE_BYTES * MAX_DOCUMENT_SOURCES;
const kinds = z.enum(MEDIA_KINDS);
const uploadPermissions = {
  receipt: 'receipts.upload',
  recipe: 'recipes.create',
} as const satisfies Record<z.infer<typeof kinds>, ShopPermission>;
export const sourceSchema = z.object({
  originalFilename: htmlFree(z.string().trim().max(255)).nullable().optional(),
  contentType: z.string().min(1),
  byteSize: z.number().int().positive(),
});
export const groupedPresignSchema = z.object({
  clientRequestId: z.guid().optional(),
  kind: kinds,
  sources: z.array(sourceSchema).min(1).max(MAX_DOCUMENT_SOURCES),
  orderId: z.never().optional(),
});
const renewSchema = z
  .object({
    uploadId: z.guid(),
    sourceIds: z.array(z.guid()).min(1).max(MAX_DOCUMENT_SOURCES).optional(),
  })
  .strict();
const completeSchema = z.object({ uploadId: z.guid() }).strict();

export interface MediaUploadDeps {
  db: Database;
  createPresignedUploadUrl: typeof createPresignedUploadUrl;
  getObjectMetadata: typeof getObjectMetadata;
  enqueueMediaJob: typeof enqueueMediaJob;
}
export const mediaUploadServices = {
  createPresignedUploadUrl,
  getObjectMetadata,
  enqueueMediaJob,
};

export function validateSourceLimits(
  sources: (z.infer<typeof sourceSchema> | undefined)[],
) {
  if (
    !Array.isArray(sources) ||
    !sources.length ||
    sources.length > MAX_DOCUMENT_SOURCES
  ) {
    throw badRequest(`Select between 1 and ${MAX_DOCUMENT_SOURCES} files`);
  }
  let total = 0;
  for (const source of sources) {
    if (!source || !Number.isInteger(source.byteSize) || source.byteSize <= 0) {
      throw badRequest('Invalid document source size');
    }
    assertContentType(source.contentType);
    if (source.byteSize > Math.min(MAX_SOURCE_BYTES, env.MAX_UPLOAD_BYTES))
      throw tooLarge('Each file must be 10 MB or smaller');
    total += source.byteSize;
  }
  if (total > MAX_DOCUMENT_BYTES) {
    throw tooLarge(
      `A document must be ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB or smaller`,
    );
  }
}

type Upload = typeof mediaUploads.$inferSelect;
export const uploadDocumentBinding = {
  receipt: sql`${mediaUploads.kind} = 'receipt' AND ${mediaUploads.recipeId} IS NULL
    AND EXISTS (SELECT 1 FROM ${receipts} WHERE ${receipts.id} = ${mediaUploads.receiptId}
      AND ${receipts.shopId} = ${mediaUploads.shopId})`,
  recipe: sql`${mediaUploads.kind} = 'recipe' AND ${mediaUploads.receiptId} IS NULL
    AND EXISTS (SELECT 1 FROM ${recipes} WHERE ${recipes.id} = ${mediaUploads.recipeId}
      AND ${recipes.shopId} = ${mediaUploads.shopId})`,
};
const boundDocument = sql`(${uploadDocumentBinding.receipt} OR ${uploadDocumentBinding.recipe})`;

async function findUpload(
  db: Pick<Database, 'select'>,
  shopId: string,
  uploadId: string,
  lock = false,
): Promise<Upload> {
  const query = db
    .select()
    .from(mediaUploads)
    .where(
      and(
        eq(mediaUploads.id, uploadId),
        eq(mediaUploads.shopId, shopId),
        boundDocument,
      ),
    )
    .limit(1);
  const [upload] = await (lock ? query.for('update') : query);
  if (!upload) throw notFound('Upload not found');
  return upload;
}

function signableSources(upload: Upload, sourceIds?: string[]) {
  if (upload.queuedAt)
    throw conflict('This document has already been submitted');
  assertSourceOwnership(upload);
  if (
    sourceIds?.some(
      (id) => !upload.sources.some((source) => source.sourceId === id),
    )
  )
    throw notFound('Upload source not found');
  return sourceIds
    ? upload.sources.filter((source) => sourceIds.includes(source.sourceId))
    : upload.sources;
}

async function signedUpload(
  deps: MediaUploadDeps,
  upload: Upload,
  sourceIds?: string[],
) {
  const selected = signableSources(upload, sourceIds);
  const sources = await Promise.all(
    selected.map(async (source) => ({
      ...source,
      uploadUrl: await deps.createPresignedUploadUrl(
        source.storagePath,
        source.contentType,
      ),
    })),
  );
  return {
    uploadId: upload.id,
    receiptId: upload.receiptId,
    recipeId: upload.recipeId,
    sources,
    method: 'PUT',
    expiresIn: env.UPLOAD_URL_TTL_SECONDS,
  };
}

function assertSourceOwnership(upload: Upload) {
  if (
    upload.sources.some(
      (source) => !source.storagePath.startsWith(`${upload.shopId}/`),
    )
  ) {
    throw notFound('Upload source not found');
  }
}

function authorizeUpload(role: ShopRole, kind: unknown) {
  const parsed = kinds.safeParse(kind);
  if (!parsed.success) throw badRequest('Unsupported document kind');
  requireShopPermission({ role }, uploadPermissions[parsed.data]);
  return parsed.data;
}

export async function presignDocument(
  deps: MediaUploadDeps,
  input: {
    body: unknown;
    shopId: string;
    userId: string;
    currency: string;
    role: ShopRole;
  },
) {
  if (
    typeof input.body === 'object' &&
    input.body &&
    'uploadId' in input.body
  ) {
    const body = parseRequest(renewSchema, input.body);
    const upload = await deps.db.transaction(async (tx) => {
      const existing = await findUpload(tx, input.shopId, body.uploadId, true);
      authorizeUpload(input.role, existing.kind);
      signableSources(existing, body.sourceIds);
      await refreshUploadHold(tx, existing);
      return existing;
    });
    return signedUpload(deps, upload, body.sourceIds);
  }
  const body = parseRequest(groupedPresignSchema, input.body);
  authorizeUpload(input.role, body.kind);
  validateSourceLimits(body.sources);
  const id = body.clientRequestId ?? randomUUID();
  const storageKinds = { receipt: 'receipts', recipe: 'recipes' } as const;
  const sources: UploadSource[] = body.sources.map((source) => ({
    sourceId: randomUUID(),
    originalFilename: source.originalFilename ?? null,
    contentType: assertContentType(source.contentType),
    byteSize: source.byteSize,
    storagePath: buildStoragePath({
      shopId: input.shopId,
      kind: storageKinds[body.kind],
      contentType: source.contentType,
    }),
  }));
  const first = sources.at(0);
  if (!first) throw badRequest('Select at least one file');
  const upload = await deps.db.transaction(async (tx) => {
    const [claimed] = await tx
      .insert(mediaUploads)
      .values({
        id,
        shopId: input.shopId,
        uploadedBy: input.userId,
        kind: body.kind,
        sources,
      })
      .onConflictDoNothing()
      .returning();
    if (!claimed) {
      const existing = await findUpload(tx, input.shopId, id, true);
      const sameSources =
        existing.sources.length === sources.length &&
        existing.sources.every((source, index) => {
          const requested = sources.at(index);
          return (
            requested &&
            source.contentType === requested.contentType &&
            source.byteSize === requested.byteSize &&
            source.originalFilename === requested.originalFilename
          );
        });
      if (existing.kind !== body.kind || !sameSources) {
        throw conflict(
          'This upload request ID belongs to a different document',
        );
      }
      signableSources(existing);
      await refreshUploadHold(tx, existing);
      return existing;
    }
    await reserveUploadCapacity(tx, input.shopId, body.kind, id);
    let receiptId: string | null = null;
    let recipeId: string | null = null;
    if (body.kind === 'receipt') {
      const [receipt] = await tx
        .insert(receipts)
        .values({
          id,
          shopId: input.shopId,
          uploadedBy: input.userId,
          currency: input.currency,
          status: 'pending',
          progressMessage: 'Uploading document',
        })
        .returning({ id: receipts.id });
      if (!receipt) throw new Error('Receipt insert returned no row');
      receiptId = receipt.id;
    } else {
      const [recipe] = await tx
        .insert(recipes)
        .values({
          id,
          shopId: input.shopId,
          name: `${(first.originalFilename ?? 'Document').slice(0, 160)} (${id})`,
          status: 'pending',
          yieldQuantity: '1',
          yieldUnit: 'portion',
          allergens: [],
        })
        .returning({ id: recipes.id });
      if (!recipe) throw new Error('Recipe insert returned no row');
      recipeId = recipe.id;
    }
    await tx
      .update(mediaUploads)
      .set({ receiptId, recipeId })
      .where(eq(mediaUploads.id, id));
    return { ...claimed, receiptId, recipeId };
  });
  return signedUpload(deps, upload);
}

export async function completeDocument(
  deps: MediaUploadDeps,
  input: {
    body: unknown;
    shopId: string;
    role: ShopRole;
    traceId?: string;
  },
) {
  const body = parseRequest(completeSchema, input.body);
  const { upload, kind, quotaLeaseToken, alreadyQueued } =
    await deps.db.transaction(async (tx) => {
      const upload = await findUpload(tx, input.shopId, body.uploadId, true);
      const kind = authorizeUpload(input.role, upload.kind);
      assertSourceOwnership(upload);
      if (upload.queuedAt || upload.processedAt) {
        return {
          upload,
          kind,
          quotaLeaseToken: await refreshUploadHold(tx, upload),
          alreadyQueued: true,
        };
      }
      validateSourceLimits(upload.sources);
      for (const source of upload.sources) {
        let actual: Awaited<ReturnType<typeof getObjectMetadata>>;
        try {
          actual = await deps.getObjectMetadata(source.storagePath);
        } catch {
          throw badRequest('A source has not finished uploading', {
            sourceId: source.sourceId,
          });
        }
        if (
          actual.byteSize !== source.byteSize ||
          actual.contentType !== source.contentType
        ) {
          throw badRequest(
            'Uploaded source does not match its declared size or type',
            { sourceId: source.sourceId },
          );
        }
      }
      const quotaLeaseToken = await refreshUploadHold(tx, upload);
      await tx
        .update(mediaUploads)
        .set({ queuedAt: new Date() })
        .where(eq(mediaUploads.id, upload.id));
      return { upload, kind, quotaLeaseToken, alreadyQueued: false };
    });
  const identity = {
    uploadId: upload.id,
    receiptId: upload.receiptId,
    recipeId: upload.recipeId,
  };
  if (upload.processedAt)
    return {
      ...identity,
      queued: true,
      dispatchOutcome: 'already_processed' as const,
    };
  const enqueued = await deps.enqueueMediaJob({
    uploadId: upload.id,
    shopId: upload.shopId,
    uploadedBy: upload.uploadedBy,
    kind,
    quotaLeaseToken,
    traceId: input.traceId,
  });
  const dispatchOutcome =
    enqueued.dispatchOutcome ??
    (enqueued.queued ? (alreadyQueued ? 'reused' : 'queued') : 'unavailable');
  return {
    ...identity,
    queued: enqueued.queued,
    dispatchOutcome,
    ...(enqueued.reason ? { reason: enqueued.reason } : {}),
  };
}
