import type { ProcessingDocument, ProcessingJob } from './contracts.js';
import { and, eq, inArray } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { prepareSourcePreviews } from '../../lib/documentPreviews.js';
import {
  receiptItems,
  receipts,
  recipes,
  recipeIngredients,
  shops,
  mediaUploads,
} from '../../db/schema/index.js';
import { type MediaJobData } from '../../lib/queue.js';

import { convertRecipeToBaseUnits } from '../../lib/recipeConversion.js';
import { publicFailureMessage } from '../../lib/jobErrors.js';
import { badRequest } from '../../lib/errors.js';
import { money, quantity as qty, unitCost } from '../../lib/money.js';
import { findOrCreateInventoryItem as findOrCreateInventoryItemOn } from '../../lib/inventory.js';

import { workerLogger } from '../../lib/logger/index.js';

import {
  prepareRecipeFallbackPrices,
  persistRecipeFallbackPrices,
} from '../../lib/recipePriceFallback.js';
import { resolveRecipeInventoryLinks } from '../../lib/recipeInventory.js';
import { resolveUniqueRecipeName } from '../../lib/recipeName.js';

import { type ReceiptProgressStage } from '../../db/schema/receipts.js';
import { setUnitsData } from '../../lib/supermarket/conversion.js';
import { validateSourceLimits } from '../../lib/mediaUploads.js';
import { matchesUploadHold, releaseUploadHold, settleUploadUsage } from '../billing/quota.persistence.js';

import type {
  ReceiptExtraction,
  RecipeExtraction,
} from '../../lib/gemini.js';
import type { Logger } from '../../lib/logger/types.js';
import type { WorkerDeps } from './processing.service.js';
export function committedLog(
  deps: WorkerDeps,
  log: Logger,
  meta: Record<string, unknown> | string,
  message?: string,
) {
  const effect = async () => {
    if (typeof meta === 'string') log.info(meta);
    else log.info({ event: 'document_processing_committed', ...meta }, message);
  };
  if (deps.afterCommit) deps.afterCommit(effect);
  else void effect();
}
export async function updateReceiptProgress(
  deps: WorkerDeps,
  shopId: string,
  receiptId: string,
  stage: ReceiptProgressStage,
  message: string,
): Promise<void> {
  await deps.db
    .update(receipts)
    .set({
      progressStage: stage,
      progressMessage: message,
      updatedAt: new Date(),
    })
    .where(
      and(eq(receipts.shopId, shopId), eq(receipts.id, receiptId)),
    );
}

export async function startReceipt(
  deps: WorkerDeps,
  data: ProcessingDocument,
  startedAt: Date,
  deadline: Date,
) {
  // Initialize processing tracking
  await deps.db
    .update(receipts)
    .set({
      status: 'processing',
      progressStage: 'extracting',
      progressMessage: 'Downloading document from storage',
      processingStartedAt: startedAt,
      processingDeadline: deadline,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(receipts.shopId, data.shopId),
        eq(receipts.id, data.documentId),
      ),
    );
}
export async function saveReceipt(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
  deadline: Date,
  extraction: ReceiptExtraction,
  itemsWithUnitsAmounts: ReturnType<typeof setUnitsData>,
) {
  const receiptId = data.documentId;
  await deps.db.transaction(async (tx) => {
    checkDeadline(deadline);
    await updateReceiptProgress(
      deps,
      data.shopId,
      receiptId,
      'validating',
      'Clearing previous line items',
    );
    await tx.delete(receiptItems).where(eq(receiptItems.receiptId, receiptId));
    await job.updateProgress(40);

    for (let i = 0; i < itemsWithUnitsAmounts.length; i++) {
      checkDeadline(deadline);
      const { item, itemEnrichment } = itemsWithUnitsAmounts[i]!;
      const progress = 40 + Math.floor((i / itemsWithUnitsAmounts.length) * 40);
      await updateReceiptProgress(
        deps,
        data.shopId,
        receiptId,
        'validating',
        `Saving line item ${i + 1} of ${itemsWithUnitsAmounts.length}`,
      );
      await job.updateProgress(progress);

      let { quantity, unitPrice, totalPrice } = item;
      if (totalPrice === null && quantity !== null && unitPrice !== null) {
        totalPrice = quantity * unitPrice;
      } else if (
        unitPrice === null &&
        quantity !== null &&
        quantity !== 0 &&
        totalPrice !== null
      ) {
        unitPrice = totalPrice / quantity;
      }
      await tx.insert(receiptItems).values({
        shopId: data.shopId,
        receiptId,
        inventoryItemId: null,
        rawName: item.rawName,
        rawMaterialName: item.rawMaterialName,
        quantity: quantity === null ? null : qty(quantity),
        unitPrice: unitPrice === null ? null : unitCost(unitPrice),
        totalPrice: totalPrice === null ? null : money(totalPrice),
        rawSrcUnit: item.rawSrcUnit,
        srcUnit: item.srcUnit,
        srcUnitAmount:
          item.srcUnitAmount === null ? null : qty(item.srcUnitAmount),
        baseUnit: item.baseUnit,
        baseUnitAmount:
          item.baseUnitAmount === null ? null : qty(item.baseUnitAmount),
        rawSku: item.rawSku,
        confidence:
          item.confidence === null ? null : item.confidence.toFixed(3),
      });
    }

    checkDeadline(deadline);
    await updateReceiptProgress(
      deps,
      data.shopId,
      receiptId,
      'validating',
      'Saving receipt',
    );
    await job.updateProgress(85);

    const derivedTotal =
      extraction.totalAmount ??
      extraction.items.reduce((sum, item) => sum + (item.totalPrice ?? 0), 0);

    // `status` and `progressStage` deliberately part ways here: the worker is
    // finished (progress stage `completed`) but the receipt is only extracted,
    // not accepted (`status` `unverified`). `verified_at` carries apply time
    // now, so `processedAt` below means "extraction finished" and nothing more.
    await tx
      .update(receipts)
      .set({
        merchantName: extraction.merchantName,
        receiptDate: extraction.receiptDate,
        totalAmount: money(derivedTotal),
        taxAmount:
          extraction.taxAmount === null ? null : money(extraction.taxAmount),
        currency: extraction.currency,
        status: 'unverified',
        progressStage: 'completed',
        progressMessage: 'Ready for verification',
        processedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
      })
      .where(eq(receipts.id, receiptId));
    await job.updateProgress(100);
  });
}
export async function claimRecipe(
  deps: WorkerDeps,
  data: ProcessingDocument,
) {
  const claimRows = await deps.db
    .select({ id: recipes.id, status: recipes.status })
    .from(recipes)
    .where(
      and(
        eq(recipes.shopId, data.shopId),
        eq(recipes.id, data.documentId),
      ),
    )
    .limit(1);
  const existingRecipe = claimRows[0];
  if (!existingRecipe) throw badRequest('Upload has no associated recipe');

  // A completed extraction may be redelivered by the queue. Preserve its links
  // (and any subsequent manual verification) instead of extracting it again.
  if (
    existingRecipe.status === 'unverified' ||
    existingRecipe.status === 'verified'
  ) {
    return existingRecipe;
  }

  await deps.db
    .update(recipes)
    .set({ status: 'processing', errorMessage: null, updatedAt: new Date() })
    .where(and(
      eq(recipes.id, data.documentId),
      eq(recipes.shopId, data.shopId),
      inArray(recipes.status, ['pending', 'processing', 'failed']),
    ));

  return existingRecipe;
}
export async function recipeShop(deps: WorkerDeps, shopId: string) {
  const shopRows = await deps.db
    .select({
      hourlyLaborCost: shops.hourlyLaborCost,
      targetProfitMargin: shops.targetProfitMargin,
      countryCode: shops.countryCode,
    })
    .from(shops)
    .where(eq(shops.id, shopId))
    .limit(1);
  const shop = shopRows[0];

  return shop;
}
export function recipeLinks(
  deps: WorkerDeps,
  shopId: string,
  ingredients: ReturnType<typeof convertRecipeToBaseUnits>['ingredients'],
) {
  return resolveRecipeInventoryLinks(deps.db, shopId, ingredients);
}
export async function saveRecipe(
  deps: WorkerDeps,
  data: ProcessingDocument,
  extraction: RecipeExtraction,
  convertedRecipe: ReturnType<typeof convertRecipeToBaseUnits>,
  linkedIngredientIds: (string | null)[],
  fallbackPrices: Awaited<ReturnType<typeof prepareRecipeFallbackPrices>>,
  shop: NonNullable<Awaited<ReturnType<typeof recipeShop>>>,
  jobLogger: Logger,
) {
  const {
    name,
    description,
    prepTimeMinutes,
    yieldQuantity,
    yieldUnit,
    allergens,
    steps,
  } = extraction;
  if (!name) throw new Error('Recipe extraction has no name');
  await deps.db.transaction(async (tx) => {
    // Re-extraction may yield a name another recipe already holds, so suffix
    // the duplicate ("Recipe Name (2)") instead of violating the (shopId, name) index.
    const uniqueName = await resolveUniqueRecipeName(
      tx,
      data.shopId,
      name,
      data.documentId,
    );
    await tx
      .update(recipes)
      .set({
        name: uniqueName,
        description,
        prepTimeMinutes: Math.max(Math.round(prepTimeMinutes ?? 0), 0),
        yieldQuantity: qty(
          yieldQuantity && yieldQuantity > 0 ? yieldQuantity : 1,
        ),
        yieldUnit: yieldUnit ?? 'portion',
        allergens,
        steps,
        status: 'unverified',
        errorMessage: null,
        updatedAt: new Date(),
      })
      .where(eq(recipes.id, data.documentId));

    // Replace ingredients
    await tx
      .delete(recipeIngredients)
      .where(eq(recipeIngredients.recipeId, data.documentId));

    const bill = convertedRecipe.ingredients.map((ingredient, index) => {
      const inventoryItemId = linkedIngredientIds[index] ?? null;
      return {
        shopId: data.shopId,
        recipeId: data.documentId,
        inventoryItemId,
        extractedName: ingredient.extractedName,
        rawMaterialName: ingredient.rawMaterialName,
        quantity: qty(
          ingredient.quantity && ingredient.quantity > 0
            ? ingredient.quantity
            : 1,
        ),
        rawSrcUnit: ingredient.rawSrcUnit ?? 'unit',
        baseUnit: ingredient.baseUnit,
        baseUnitAmount: ingredient.baseUnitAmount?.toFixed(3) ?? null,
      };
    });

    if (bill.length) await tx.insert(recipeIngredients).values(bill);
    await persistRecipeFallbackPrices(
      tx,
      data.shopId,
      shop.countryCode,
      data.documentId,
      fallbackPrices,
    );
  });

  committedLog(
    deps,
    jobLogger,
    {
      recipeId: data.documentId,
      hourlyLaborCost: shop?.hourlyLaborCost,
    },
    'recipe extracted and set to unverified',
  );
}
export async function recordTerminalFailure(
  deps: WorkerDeps,
  data: MediaJobData,
  error: unknown,
  expiredBefore?: Date,
): Promise<void> {
  const token = data.quotaLeaseToken;

  const message = publicFailureMessage(error);
  const isTimeout =
    error instanceof Error && error.message.includes('deadline exceeded');
  try {
    await deps.db.transaction(async (tx) => {
      const group = await lockGroupedUpload(tx, data);
      if (!group?.upload.queuedAt || !(await matchesUploadHold(tx, group.upload, token, expiredBefore))) return;
      await writeTerminalFailure(tx, data, group.documentId, message, isTimeout);
      await releaseUploadHold(tx, group.upload, token);
      await tx.update(mediaUploads).set({ queuedAt: null }).where(eq(mediaUploads.id, group.upload.id));
    });
  } catch (updateError) {
    workerLogger
      .child({
        kind: data.kind,
        shopId: data.shopId,
        userId: data.uploadedBy ?? undefined,
        traceId: data.traceId,
      })
      .error(
        {
          errorType:
            updateError instanceof Error
              ? updateError.constructor.name
              : typeof updateError,
        },
        'could not record terminal failure',
      );
  }
}

async function writeTerminalFailure(
  database: Pick<Database, 'update'>, data: MediaJobData, documentId: string, message: string, isTimeout: boolean,
) {
  if (data.kind === 'receipt') {
    await database
      .update(receipts)
      .set({
        status: 'failed',
        progressStage: isTimeout ? 'failed' : undefined,
        progressMessage: isTimeout ? 'Processing timed out' : undefined,
        errorMessage: message.slice(0, 1000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(receipts.shopId, data.shopId),
          eq(receipts.id, documentId),
          inArray(receipts.status, ['pending', 'processing', 'failed']),
        ),
      );
  } else if (data.kind === 'recipe') {
    await database
      .update(recipes)
      .set({
        status: 'failed',
        errorMessage: message.slice(0, 1000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(recipes.shopId, data.shopId),
          eq(recipes.id, documentId),
          inArray(recipes.status, ['pending', 'processing', 'failed']),
        ),
      );
  }
}

export async function findOrCreateInventoryItem(
  deps: WorkerDeps,
  shopId: string,
  rawName: string,
  unit: string | null,
): Promise<string | null> {
  return findOrCreateInventoryItemOn(deps.db, shopId, rawName, unit);
}

export function checkDeadline(deadline: Date | null) {
  if (deadline && new Date() > deadline)
    throw new Error('Processing deadline exceeded');
}

async function lockGroupedUpload(tx: DatabaseTransaction, data: MediaJobData) {
  const [association] = await tx
    .select()
    .from(mediaUploads)
    .where(
      and(
        eq(mediaUploads.id, data.uploadId),
        eq(mediaUploads.shopId, data.shopId),
      ),
    )
    .limit(1);
  if (!association || association.processedAt || association.kind !== data.kind) return;
  const isReceipt = data.kind === 'receipt';
  const documentTable = isReceipt ? receipts : recipes;
  const documentId = isReceipt ? association.receiptId : association.recipeId;
  if (!documentId) throw badRequest('Upload has no associated document');
  // Deletion and processing share document -> upload lock order.
  const [document] = await tx
    .select({ id: documentTable.id })
    .from(documentTable)
    .where(
      and(
        eq(documentTable.id, documentId),
        eq(documentTable.shopId, data.shopId),
      ),
    )
    .limit(1)
    .for('update');
  if (!document) return;
  const [upload] = await tx
    .select()
    .from(mediaUploads)
    .where(
      and(
        eq(mediaUploads.id, data.uploadId),
        eq(mediaUploads.shopId, data.shopId),
      ),
    )
    .limit(1)
    .for('update');
  if (!upload || upload.processedAt) return;
  const currentDocumentId = isReceipt ? upload.receiptId : upload.recipeId;
  if (currentDocumentId !== documentId || upload.kind !== data.kind) {
    throw badRequest('Upload document association changed during processing');
  }
  return { upload, documentId };
}

async function lockQueuedGroup(tx: DatabaseTransaction, data: MediaJobData) {
  const group = await lockGroupedUpload(tx, data);
  if (!group || !(await matchesUploadHold(tx, group.upload, data.quotaLeaseToken))) return;
  if (!group.upload.queuedAt) throw badRequest('Document has not completed uploading');
  validateSourceLimits(group.upload.sources);
  return group;
}

export async function claimRecipeGroup(deps: WorkerDeps, data: MediaJobData) {
  return deps.db.transaction(async (tx) => {
    const group = await lockQueuedGroup(tx, data);
    if (!group) return;
    const current = { ...data, documentId: group.documentId, sources: group.upload.sources };
    const recipe = await claimRecipe({ ...deps, db: tx as unknown as Database }, current);
    return { current, recipe };
  });
}

export function captureGroupSources(deps: WorkerDeps, current: ProcessingDocument) {
  const sourceBytes = new Map<string, Uint8Array>();
  const createPreview = deps.createSourcePreview;
  return {
    getObjectBytes: async (path: string) => {
      const bytes = await deps.getObjectBytes(path);
      sourceBytes.set(path, bytes);
      return bytes;
    },
    previews: () => {
      if (!createPreview) return current.sources;
      return prepareSourcePreviews(current.sources, async (source) => {
        const bytes = sourceBytes.get(source.storagePath);
        if (!bytes) throw new Error('Source bytes unavailable');
        return createPreview(source, bytes);
      }, (source) => {
        workerLogger.warn({
          event: 'document_preview_failed', shopId: current.shopId, uploadId: current.uploadId,
          sourceId: source.sourceId, contentType: source.contentType,
        }, 'preview unavailable; original retained');
      });
    },
  };
}

export async function processGroup(
  deps: WorkerDeps,
  data: MediaJobData,
  operation: (deps: WorkerDeps, data: ProcessingDocument) => Promise<void>,
  prepared?: { current: ProcessingDocument; sources: ProcessingDocument['sources'] },
) {
  await deps.db.transaction(async (tx) => {
    const group = await lockQueuedGroup(tx, data);
    if (!group) return;
    const { upload, documentId } = group;
    const current = { ...data, documentId, sources: upload.sources };
    const transactionDeps = { ...deps, db: tx as unknown as Database };
    let sources;
    if (prepared) {
      if (prepared.current.documentId !== documentId ||
          JSON.stringify(prepared.current.sources) !== JSON.stringify(upload.sources)) {
        throw new Error('Recipe sources changed during processing');
      }
      await operation(transactionDeps, current);
      sources = prepared.sources;
    } else {
      const captured = captureGroupSources(deps, current);
      await operation({ ...transactionDeps, getObjectBytes: captured.getObjectBytes }, current);
      sources = await captured.previews();
    }
    const processedAt = new Date();
    await settleUploadUsage(tx, upload, data.quotaLeaseToken, processedAt);
    await tx
      .update(mediaUploads)
      .set({ processedAt, sources })
      .where(eq(mediaUploads.id, upload.id));
  });
}
