import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  mediaUploads,
  receiptItems,
  receipts,
  recipeIngredients,
  recipes,
  shops,
} from '../../db/schema/index.js';
import type { ReceiptProgressStage } from '../../db/schema/receipts.js';
import type { DatabaseTransaction } from '../../db/types.js';
import { prepareSourcePreviews } from '../../lib/documentPreviews.js';
import { badRequest } from '../../lib/errors.js';
import type { ReceiptExtraction, RecipeExtraction } from '../../lib/gemini.js';
import { findOrCreateInventoryItem as findOrCreateInventoryItemOn } from '../../lib/inventory.js';
import {
  ExtractionTimeoutError,
  publicFailureMessage,
} from '../../lib/jobErrors.js';
import { getSafeErrorDiagnostics } from '../../lib/logger/diagnostics.js';
import { workerLogger } from '../../lib/logger/index.js';
import type { Logger } from '../../lib/logger/types.js';
import { validateSourceLimits } from '../../lib/mediaUploads.js';
import { money, quantity as qty, unitCost } from '../../lib/money.js';
import type { MediaJobData } from '../../lib/queue.js';
import type { convertRecipeToBaseUnits } from '../../lib/recipeConversion.js';
import { resolveRecipeInventoryLinks } from '../../lib/recipeInventory.js';
import { resolveUniqueRecipeName } from '../../lib/recipeName.js';
import type { PreparedRecipePrices } from '../../lib/recipePriceFallback.js';
import type { setUnitsData } from '../../lib/supermarket/conversion.js';
import { recordQuotaOutcome } from '../../telemetry/quota.js';
import {
  observeDocumentCommit,
  type TransactionOutcome,
  type TransactionSettlement,
} from '../../telemetry/transaction.js';
import {
  inspectUploadHoldState,
  matchesUploadHold,
  releaseUploadHold,
  settleUploadUsage,
  type UploadHoldReleaseResult,
} from '../billing/quota.persistence.js';
import { type ProcessingDocument, ReceiptAttemptFailure } from './contracts.js';
import { resolveRecipeLines } from './processing.recipe-lines.js';
import type { WorkerCommitDeps, WorkerDeps } from './processing.service.js';
export function committedLog(
  deps: Pick<WorkerDeps, 'afterCommit'>,
  log: Logger,
  meta: Record<string, unknown> | string,
  message?: string,
) {
  const effect = () => {
    if (typeof meta === 'string') log.info(meta);
    else log.info({ event: 'document_processing_committed', ...meta }, message);
  };
  if (deps.afterCommit) deps.afterCommit(effect);
  else effect();
}
export async function updateReceiptProgress(
  deps: WorkerDeps,
  shopId: string,
  receiptId: string,
  stage: ReceiptProgressStage,
  message: string,
  startedAt: Date,
): Promise<void> {
  await deps.db
    .update(receipts)
    .set({
      progressStage: stage,
      progressMessage: message,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(receipts.shopId, shopId),
        eq(receipts.id, receiptId),
        eq(receipts.processingStartedAt, startedAt),
      ),
    );
}

export async function startReceipt(
  database: Pick<Database, 'update'>,
  data: ProcessingDocument,
  startedAt: Date,
  deadline: Date,
) {
  await database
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
      and(eq(receipts.shopId, data.shopId), eq(receipts.id, data.documentId)),
    );
}
export async function saveReceipt(
  tx: Pick<Database, 'delete' | 'insert' | 'update'>,
  data: ProcessingDocument,
  deadline: Date,
  extraction: ReceiptExtraction,
  itemsWithUnitsAmounts: ReturnType<typeof setUnitsData>,
) {
  const receiptId = data.documentId;
  checkDeadline(deadline);
  await tx.delete(receiptItems).where(eq(receiptItems.receiptId, receiptId));

  for (const { item } of itemsWithUnitsAmounts) {
    checkDeadline(deadline);

    const { quantity } = item;
    let { unitPrice, totalPrice } = item;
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
      confidence: item.confidence === null ? null : item.confidence.toFixed(3),
    });
  }

  checkDeadline(deadline);

  const derivedTotal =
    extraction.totalAmount ??
    extraction.items.reduce((sum, item) => sum + (item.totalPrice ?? 0), 0);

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
}
export async function claimRecipe(
  deps: Pick<WorkerCommitDeps, 'db'>,
  data: ProcessingDocument,
) {
  const claimRows = await deps.db
    .select({ id: recipes.id, status: recipes.status })
    .from(recipes)
    .where(
      and(eq(recipes.shopId, data.shopId), eq(recipes.id, data.documentId)),
    )
    .limit(1);
  const existingRecipe = claimRows[0];
  if (!existingRecipe) throw badRequest('Upload has no associated recipe');

  if (
    existingRecipe.status === 'unverified' ||
    existingRecipe.status === 'verified'
  ) {
    return existingRecipe;
  }

  await deps.db
    .update(recipes)
    .set({ status: 'processing', errorMessage: null, updatedAt: new Date() })
    .where(
      and(
        eq(recipes.id, data.documentId),
        eq(recipes.shopId, data.shopId),
        inArray(recipes.status, ['pending', 'processing', 'failed']),
      ),
    );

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
  deps: WorkerCommitDeps,
  data: ProcessingDocument,
  recipe: RecipeExtraction,
  linkedIngredientIds: (string | null)[],
  fallbackPrices: PreparedRecipePrices,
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
  } = recipe;
  if (!name) throw new Error('Recipe extraction has no name');
  const conversionEvents = await deps.db.transaction(async (tx) => {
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

    await tx
      .delete(recipeIngredients)
      .where(eq(recipeIngredients.recipeId, data.documentId));

    const { bill, events } = await resolveRecipeLines(
      tx,
      data,
      recipe,
      linkedIngredientIds,
      fallbackPrices,
      shop.countryCode,
    );
    if (bill.length) await tx.insert(recipeIngredients).values(bill);
    return events;
  });

  for (const event of conversionEvents) {
    committedLog(
      deps,
      workerLogger,
      { event: 'recipe_conversion', ...event },
      'recipe ingredient conversion',
    );
  }
  committedLog(
    deps,
    jobLogger,
    {
      recipeId: data.documentId,
      hourlyLaborCost: shop.hourlyLaborCost,
    },
    'recipe extracted and set to unverified',
  );
}
export interface TerminalFailureRecordResult {
  failurePersisted: boolean;
  documentState: 'failed' | 'unknown';
  quotaOutcome: 'reserved' | 'committed' | 'released' | 'unknown';
  written: boolean;
  settlementOutcome: TransactionOutcome;
}

function failureDocumentCorrelation(
  data: MediaJobData,
  documentId: string | undefined,
  jobRunId: string | undefined,
) {
  return {
    shopId: data.shopId,
    uploadId: data.uploadId,
    userId: data.uploadedBy ?? undefined,
    jobRunId,
    ...(documentId
      ? data.kind === 'receipt'
        ? { receiptId: documentId }
        : { recipeId: documentId }
      : {}),
  };
}

function finalizeQuotaReleaseOutcome(params: {
  settlement: TransactionSettlement;
  release?: UploadHoldReleaseResult;
  mismatch?: 'committed' | 'already_released' | 'stale_attempt' | 'unknown';
  recovery: boolean;
  durationMs: number;
  correlation: ReturnType<typeof failureDocumentCorrelation>;
}): TerminalFailureRecordResult['quotaOutcome'] {
  const quotaOp = params.recovery ? 'quota.sweep' : 'quota.release';
  if (params.release) {
    if (params.settlement.outcome !== 'committed') {
      recordQuotaOutcome({
        operation: quotaOp,
        outcome: 'unknown',
        reason: 'commit_unconfirmed',
        durationMs: params.durationMs,
        affectedRowCount: params.release.affectedRowCount,
        correlation: params.correlation,
      });
      return 'unknown';
    }
    if (params.release.outcome === 'released') {
      recordQuotaOutcome({
        operation: quotaOp,
        outcome: params.recovery ? 'recovered' : 'released',
        reason: 'none',
        durationMs: params.durationMs,
        affectedRowCount: params.release.affectedRowCount,
        correlation: params.correlation,
      });
      return 'released';
    }
    recordQuotaOutcome({
      operation: quotaOp,
      outcome: params.release.outcome,
      reason: params.release.outcome,
      durationMs: params.durationMs,
      affectedRowCount: 0,
      correlation: params.correlation,
    });
    return params.release.outcome === 'already_released'
      ? 'released'
      : 'unknown';
  }
  if (params.mismatch) {
    recordQuotaOutcome({
      operation: quotaOp,
      outcome: params.mismatch,
      reason:
        params.mismatch === 'committed' ? 'already_processed' : params.mismatch,
      durationMs: params.durationMs,
      affectedRowCount: 0,
      correlation: params.correlation,
    });
    if (params.mismatch === 'already_released') return 'released';
    if (params.mismatch === 'committed') return 'committed';
  }
  return 'unknown';
}

export async function recordTerminalFailure(
  deps: WorkerDeps,
  data: MediaJobData,
  error: unknown,
  expiredBefore?: Date,
  options?: { jobRunId?: string; recovery?: boolean },
): Promise<TerminalFailureRecordResult> {
  const token = data.quotaLeaseToken;
  const startedAt = performance.now();
  const recovery = options?.recovery === true;

  const attempt = error instanceof ReceiptAttemptFailure ? error : undefined;
  const reason = attempt ? attempt.cause : error;
  const message = publicFailureMessage(reason);
  const isTimeout =
    reason instanceof ExtractionTimeoutError ||
    (reason instanceof Error && reason.message.includes('deadline exceeded'));
  const state: {
    written: boolean;
    documentId?: string;
    release?: UploadHoldReleaseResult;
    mismatch?: 'committed' | 'already_released' | 'stale_attempt' | 'unknown';
  } = { written: false };
  const operation =
    data.kind === 'receipt' ? 'receipt.failure' : 'recipe.failure';
  const processOperation =
    data.kind === 'receipt' ? 'receipt.process' : 'recipe.process';
  const quotaOp = recovery ? 'quota.sweep' : 'quota.release';
  try {
    const settlement = await observeDocumentCommit(
      operation,
      {
        shopId: data.shopId,
        uploadId: data.uploadId,
        jobRunId: options?.jobRunId,
      },
      undefined,
      (step) =>
        deps.db.transaction(async (tx) => {
          const group = await lockGroupedUpload(tx, data);
          if (!group?.upload.queuedAt) return;
          state.documentId = group.documentId;
          if (
            !(await matchesUploadHold(tx, group.upload, token, expiredBefore))
          ) {
            const inspected = await inspectUploadHoldState(
              tx,
              group.upload,
              token,
              expiredBefore,
            );
            state.mismatch =
              inspected === 'reserved' ? 'stale_attempt' : inspected;
            return;
          }
          if (
            attempt &&
            group.receipt?.processingStartedAt?.getTime() !==
              attempt.startedAt.getTime()
          ) {
            state.mismatch = 'stale_attempt';
            return;
          }
          step('failure.record');
          await writeTerminalFailure(
            tx,
            data,
            group.documentId,
            message,
            isTimeout,
          );
          state.written = true;
          step('quota.release');
          state.release = await releaseUploadHold(tx, group.upload, token);
          step('upload.clear_queue');
          await tx
            .update(mediaUploads)
            .set({ queuedAt: null })
            .where(eq(mediaUploads.id, group.upload.id));
          step('transaction.commit');
        }),
    );
    const correlation = failureDocumentCorrelation(
      data,
      state.documentId,
      options?.jobRunId,
    );
    const failurePersisted =
      state.written && settlement.outcome === 'committed';
    const documentState: 'failed' | 'unknown' = failurePersisted
      ? 'failed'
      : 'unknown';
    const quotaOutcome = finalizeQuotaReleaseOutcome({
      settlement,
      release: state.release,
      mismatch: state.mismatch,
      recovery,
      durationMs: performance.now() - startedAt,
      correlation,
    });
    return {
      failurePersisted,
      documentState,
      quotaOutcome,
      written: state.written,
      settlementOutcome: settlement.outcome,
    };
  } catch (updateError) {
    const durationMs = Math.max(0, performance.now() - startedAt);
    const correlation = failureDocumentCorrelation(
      data,
      state.documentId,
      options?.jobRunId,
    );
    recordQuotaOutcome({
      operation: quotaOp,
      outcome: 'failed',
      reason: 'compensation_failed',
      durationMs,
      affectedRowCount: 0,
      error: updateError,
      correlation,
    });
    workerLogger.event(
      {
        event: 'document_processing_completed',
        timestamp: new Date().toISOString(),
        level: 'error',
        operation: processOperation,
        kind: data.kind,
        durationMs,
        outcome: 'failure',
        stage: operation,
        reason: 'failure_persistence_failed',
        documentState: 'unknown',
        failurePersisted: false,
        quotaOutcome: 'unknown',
        ...getSafeErrorDiagnostics(updateError, {
          operation: 'processing.record_failure',
        }),
      },
      correlation,
    );
    workerLogger
      .child({
        kind: data.kind,
        shopId: data.shopId,
        userId: data.uploadedBy ?? undefined,
      })
      .error(
        getSafeErrorDiagnostics(updateError, {
          operation: 'processing.record_failure',
        }),
        'could not record terminal failure',
      );
    return {
      failurePersisted: false,
      documentState: 'unknown',
      quotaOutcome: 'unknown',
      written: false,
      settlementOutcome: 'unknown',
    };
  }
}

async function writeTerminalFailure(
  database: Pick<Database, 'update'>,
  data: MediaJobData,
  documentId: string,
  message: string,
  isTimeout: boolean,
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
  } else {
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
  if (!association || association.processedAt || association.kind !== data.kind)
    return;
  const isReceipt = data.kind === 'receipt';
  const documentId = isReceipt ? association.receiptId : association.recipeId;
  if (!documentId) throw badRequest('Upload has no associated document');
  let receipt:
    | Pick<typeof receipts.$inferSelect, 'status' | 'processingStartedAt'>
    | undefined;
  if (isReceipt) {
    [receipt] = await tx
      .select({
        status: receipts.status,
        processingStartedAt: receipts.processingStartedAt,
      })
      .from(receipts)
      .where(and(eq(receipts.id, documentId), eq(receipts.shopId, data.shopId)))
      .limit(1)
      .for('update');
    if (!receipt) return;
  } else {
    const [recipe] = await tx
      .select({ id: recipes.id })
      .from(recipes)
      .where(and(eq(recipes.id, documentId), eq(recipes.shopId, data.shopId)))
      .limit(1)
      .for('update');
    if (!recipe) return;
  }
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
  return { upload, documentId, receipt };
}

async function lockQueuedGroup(tx: DatabaseTransaction, data: MediaJobData) {
  const group = await lockGroupedUpload(tx, data);
  if (
    !group ||
    !(await matchesUploadHold(tx, group.upload, data.quotaLeaseToken))
  )
    return;
  if (!group.upload.queuedAt)
    throw badRequest('Document has not completed uploading');
  validateSourceLimits(group.upload.sources);
  return group;
}

export async function claimRecipeGroup(deps: WorkerDeps, data: MediaJobData) {
  return deps.db.transaction(async (tx) => {
    const group = await lockQueuedGroup(tx, data);
    if (!group) return;
    const current = {
      ...data,
      documentId: group.documentId,
      sources: group.upload.sources,
    };
    const recipe = await claimRecipe({ db: tx }, current);
    return { current, recipe };
  });
}

export async function claimReceiptGroup(
  deps: WorkerDeps,
  data: MediaJobData,
  timeoutMs: number,
) {
  return deps.db.transaction(async (tx) => {
    const group = await lockQueuedGroup(tx, data);
    if (
      !group?.receipt ||
      group.receipt.status === 'verified' ||
      group.receipt.status === 'unverified'
    )
      return;
    const current = {
      ...data,
      documentId: group.documentId,
      sources: group.upload.sources,
    };
    const previousStart = group.receipt.processingStartedAt?.getTime() ?? 0;
    const startedAt = new Date(Math.max(Date.now(), previousStart + 1));
    const deadline = new Date(startedAt.getTime() + timeoutMs);
    await startReceipt(tx, current, startedAt, deadline);
    return { current, startedAt, deadline };
  });
}

export function captureGroupSources(
  deps: WorkerDeps,
  current: ProcessingDocument,
) {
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
      return prepareSourcePreviews(
        current.sources,
        async (source) => {
          const bytes = sourceBytes.get(source.storagePath);
          if (!bytes) throw new Error('Source bytes unavailable');
          return createPreview(source, bytes);
        },
        (source) => {
          workerLogger.warn(
            {
              event: 'document_preview_failed',
              shopId: current.shopId,
              uploadId: current.uploadId,
              sourceId: source.sourceId,
              contentType: source.contentType,
            },
            'preview unavailable; original retained',
          );
        },
      );
    },
  };
}

export async function processGroup(
  deps: WorkerDeps,
  data: MediaJobData,
  operation: (
    deps: WorkerCommitDeps,
    data: ProcessingDocument,
  ) => Promise<void>,
  prepared: {
    current: ProcessingDocument;
    sources: ProcessingDocument['sources'];
    receiptStartedAt?: Date;
    attempt?: number;
    jobRunId?: string;
  },
): Promise<{ executed: boolean; settlement: TransactionSettlement }> {
  const startedAt = performance.now();
  const correlation = {
    shopId: data.shopId,
    uploadId: data.uploadId,
    jobRunId: prepared.jobRunId,
    ...(data.kind === 'receipt'
      ? { receiptId: prepared.current.documentId }
      : { recipeId: prepared.current.documentId }),
  };
  const runState = { executed: false };
  const settlement = await observeDocumentCommit(
    data.kind === 'receipt' ? 'receipt.commit' : 'recipe.commit',
    correlation,
    prepared.attempt,
    (step) =>
      deps.db.transaction(async (tx) => {
        const group = await lockQueuedGroup(tx, data);
        if (!group) return;
        const { upload, documentId } = group;
        if (
          prepared.receiptStartedAt &&
          (group.receipt?.status !== 'processing' ||
            group.receipt.processingStartedAt?.getTime() !==
              prepared.receiptStartedAt.getTime())
        ) {
          return;
        }
        const current = { ...data, documentId, sources: upload.sources };
        const transactionDeps = { ...deps, db: tx };
        if (
          prepared.current.documentId !== documentId ||
          JSON.stringify(prepared.current.sources) !==
            JSON.stringify(upload.sources)
        ) {
          throw new Error('Document sources changed during processing');
        }
        step(data.kind === 'receipt' ? 'receipt.save' : 'recipe.save');
        await operation(transactionDeps, current);
        const processedAt = new Date();
        step('quota.settle');
        await settleUploadUsage(tx, upload, data.quotaLeaseToken, processedAt);
        step('upload.complete');
        await tx
          .update(mediaUploads)
          .set({ processedAt, sources: prepared.sources })
          .where(eq(mediaUploads.id, upload.id));
        runState.executed = true;
        step('transaction.commit');
      }),
  );
  if (runState.executed) {
    recordQuotaOutcome({
      operation: 'quota.settle',
      outcome: settlement.outcome === 'committed' ? 'committed' : 'unknown',
      reason:
        settlement.outcome === 'committed' ? 'none' : 'commit_unconfirmed',
      durationMs: performance.now() - startedAt,
      affectedRowCount: settlement.outcome === 'committed' ? 1 : 0,
      correlation,
    });
  }
  return { executed: runState.executed, settlement };
}
