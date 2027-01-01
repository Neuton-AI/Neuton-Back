import { type Database, db } from '../../db/client.js';
import type { SourcePreview, UploadSource } from '../../db/schema/uploads.js';
import { env } from '../../env.js';
import {
  createDocumentPreview,
  previewStoragePath,
} from '../../lib/documentPreviews.js';
import { assertDocumentMagicBytes } from '../../lib/documentSignatures.js';
import { badRequest } from '../../lib/errors.js';
import {
  type DocumentInput,
  extractReceipt,
  extractRecipe,
} from '../../lib/gemini.js';
import { ExtractionTimeoutError } from '../../lib/jobErrors.js';
import { workerLogger } from '../../lib/logger/index.js';
import type { MediaJobData } from '../../lib/queue.js';
import { convertRecipeToBaseUnits } from '../../lib/recipeConversion.js';
import {
  normalizePriceName,
  prepareRecipeFallbackPrices,
} from '../../lib/recipePriceFallback.js';
import { getObjectBytes, putPreviewBytes } from '../../lib/storage.js';
import { setUnitsData } from '../../lib/supermarket/conversion.js';
import {
  enrichReciptItems,
  searchProductForCountry,
} from '../../lib/supermarket/product-search.js';
import { ProcessingTracker } from '../../telemetry/processing.js';
import {
  type ProcessingDocument,
  type ProcessingJob,
  ReceiptAttemptFailure,
} from './contracts.js';
import {
  captureGroupSources,
  checkDeadline,
  claimReceiptGroup,
  claimRecipe,
  claimRecipeGroup,
  committedLog,
  processGroup,
  recipeLinks,
  recipeShop,
  saveReceipt,
  saveRecipe,
  startReceipt,
  updateReceiptProgress,
} from './processing.persistence.js';

function jobLogContext(
  data: MediaJobData,
  job: Pick<ProcessingJob, 'jobRunId' | 'attemptsStarted'>,
) {
  return {
    entryPoint: 'worker',
    kind: data.kind,
    uploadId: data.uploadId,
    shopId: data.shopId,
    userId: data.uploadedBy ?? undefined,
    jobRunId: job.jobRunId,
    attempt: job.attemptsStarted,
  };
}

type WorkerTransactionDatabase =
  Database | Parameters<Parameters<Database['transaction']>[0]>[0];

type CommitEffect = () => void | Promise<void>;

export type WorkerCommitDeps = Omit<WorkerDeps, 'db'> & {
  db: WorkerTransactionDatabase;
};

export interface WorkerDeps {
  afterCommit?: (effect: CommitEffect) => void;
  db: Database;
  getObjectBytes: (key: string) => Promise<Uint8Array>;
  extractReceipt: typeof extractReceipt;
  extractRecipe: typeof extractRecipe;
  searchProductForCountry: typeof searchProductForCountry;
  createSourcePreview?: (
    source: UploadSource,
    bytes: Uint8Array,
  ) => Promise<SourcePreview>;
}

export const defaultWorkerDeps: WorkerDeps = {
  db,
  getObjectBytes,
  extractReceipt,
  extractRecipe,
  searchProductForCountry,
  createSourcePreview: async (source, bytes) => {
    const preview = await createDocumentPreview(bytes, source.contentType);
    const storagePath = previewStoragePath(source.storagePath);
    await putPreviewBytes(storagePath, preview.bytes);
    return {
      storagePath,
      contentType: 'image/webp',
      width: preview.width,
      height: preview.height,
    };
  },
};

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export async function loadDocumentInput(
  deps: Pick<WorkerDeps, 'getObjectBytes'>,
  { sources, shopId }: Pick<ProcessingDocument, 'sources' | 'shopId'>,
): Promise<DocumentInput> {
  if (
    sources.some(
      (source) =>
        typeof source.storagePath !== 'string' ||
        !source.storagePath.startsWith(`${shopId}/`),
    )
  ) {
    throw badRequest('Invalid document source');
  }
  const documents = [];
  for (const source of sources) {
    const bytes = await deps.getObjectBytes(source.storagePath);
    if (bytes.byteLength !== source.byteSize) {
      throw badRequest('Document source size changed after submission');
    }
    assertDocumentMagicBytes(bytes, source.contentType);
    documents.push({ mimeType: source.contentType, data: toBase64(bytes) });
  }
  if (!documents[0]) throw badRequest('Document has no sources');
  return { ...documents[0], sources: documents };
}

export async function processReceipt(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
) {
  const shop = await recipeShop(deps, data.shopId);
  if (!shop) return;
  const startedAt = new Date();
  const deadline = new Date(
    startedAt.getTime() + env.RECEIPT_PROCESSING_TIMEOUT_MS,
  );
  await startReceipt(deps.db, data, startedAt, deadline);
  const save = await prepareReceipt(
    deps,
    data,
    job,
    startedAt,
    deadline,
    shop.countryCode,
  );
  const effects: CommitEffect[] = [];
  await deps.db.transaction((tx) =>
    save({
      ...deps,
      db: tx,
      afterCommit: (effect) => {
        effects.push(effect);
      },
    }),
  );
  for (const effect of effects) await effect();
}

async function prepareReceipt(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
  startedAt: Date,
  deadline: Date,
  countryCode: NonNullable<
    Awaited<ReturnType<typeof recipeShop>>
  >['countryCode'],
  tracker?: ProcessingTracker,
) {
  const logContext = jobLogContext(data, job);
  const jobLogger = workerLogger.child(logContext);
  const runStage = <T>(
    stage: Parameters<ProcessingTracker['stage']>[0],
    fn: () => Promise<T> | T,
  ) => (tracker ? tracker.stage(stage, fn) : Promise.resolve(fn()));

  const document = await runStage('receipt.download', () =>
    loadDocumentInput(deps, data),
  );
  checkDeadline(deadline);

  await updateReceiptProgress(
    deps,
    data.shopId,
    data.documentId,
    'extracting',
    'Extracting receipt data with AI',
    startedAt,
  );
  await job.updateProgress(10);

  const extraction = await runStage('receipt.extract', async () => {
    const extracted = await deps.extractReceipt(document, logContext);
    checkDeadline(deadline);
    if (!extracted) {
      throw new Error('Gemini returned no parsable receipt extraction');
    }
    return extracted;
  });

  const receiptItemsWithEnrichment = await runStage('receipt.enrich', () =>
    enrichReciptItems(extraction, deps.searchProductForCountry(countryCode)),
  );
  const itemCount = receiptItemsWithEnrichment.length;
  const matchedItemCount = receiptItemsWithEnrichment.filter(
    ({ itemEnrichment }) => itemEnrichment.length > 0,
  ).length;
  tracker?.setCounts({
    itemCount,
    matchedItemCount,
    unmatchedItemCount: itemCount - matchedItemCount,
  });

  const itemsWithUnitsAmounts = await runStage('receipt.normalize', () =>
    setUnitsData(receiptItemsWithEnrichment),
  );
  const derivedTotal =
    extraction.totalAmount ??
    extraction.items.reduce((sum, item) => sum + (item.totalPrice ?? 0), 0);
  tracker?.setReceiptTotal(derivedTotal, extraction.currency);

  await updateReceiptProgress(
    deps,
    data.shopId,
    data.documentId,
    'validating',
    'Validating extracted data',
    startedAt,
  );
  await job.updateProgress(30);
  return async (transactionDeps: WorkerCommitDeps) => {
    await saveReceipt(
      transactionDeps.db,
      data,
      deadline,
      extraction,
      itemsWithUnitsAmounts,
    );
    transactionDeps.afterCommit?.(async () => {
      await job.updateProgress(100);
    });
    committedLog(
      { ...deps, afterCommit: transactionDeps.afterCommit },
      jobLogger,
      { items: extraction.items.length },
      'receipt extracted, awaiting verification',
    );
  };
}

export async function processRecipe(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
) {
  if (!(await recipeShop(deps, data.shopId))) return;
  const existingRecipe = await claimRecipe(deps, data);
  if (
    existingRecipe.status === 'unverified' ||
    existingRecipe.status === 'verified'
  )
    return;
  const save = await prepareRecipe(deps, data, job);
  await save?.(deps);
}

async function prepareRecipe(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: Pick<ProcessingJob, 'jobRunId' | 'attemptsStarted'>,
  tracker?: ProcessingTracker,
) {
  const logContext = jobLogContext(data, job);
  const jobLogger = workerLogger.child(logContext);
  const runStage = <T>(
    stage: Parameters<ProcessingTracker['stage']>[0],
    fn: () => Promise<T> | T,
  ) => (tracker ? tracker.stage(stage, fn) : Promise.resolve(fn()));

  const document = await runStage('recipe.download', () =>
    loadDocumentInput(deps, data),
  );
  const extraction = await runStage('recipe.extract', async () => {
    const extracted = await deps.extractRecipe(document, logContext);
    if (!extracted?.name) {
      throw new Error('Gemini returned no parsable recipe extraction');
    }
    return extracted;
  });

  const convertedRecipe = await runStage('recipe.normalize', () =>
    convertRecipeToBaseUnits(extraction),
  );

  const enriched = await runStage('recipe.enrich', async () => {
    const shop = await recipeShop(deps, data.shopId);
    if (!shop) return undefined;
    const linkedIngredientIds = await recipeLinks(
      deps,
      data.shopId,
      convertedRecipe.ingredients,
    );
    const fallbackPrices = await prepareRecipeFallbackPrices(
      convertedRecipe.ingredients.map((ingredient, index) => ({
        ...ingredient,
        inventoryItemId: linkedIngredientIds[index] ?? null,
      })),
      deps.searchProductForCountry(shop.countryCode),
    );
    return { shop, linkedIngredientIds, fallbackPrices };
  });
  if (!enriched) return;

  const { shop, linkedIngredientIds, fallbackPrices } = enriched;
  const itemCount = convertedRecipe.ingredients.length;
  const matchedItemCount = convertedRecipe.ingredients.filter(
    (ingredient, index) =>
      linkedIngredientIds[index] != null ||
      fallbackPrices.get(normalizePriceName(ingredient.rawMaterialName)) !=
        null,
  ).length;
  tracker?.setCounts({
    itemCount,
    matchedItemCount,
    unmatchedItemCount: itemCount - matchedItemCount,
  });

  return (transactionDeps: WorkerCommitDeps) =>
    saveRecipe(
      transactionDeps,
      data,
      convertedRecipe,
      linkedIngredientIds,
      fallbackPrices,
      shop,
      jobLogger,
    );
}

export {
  findOrCreateInventoryItem,
  recordTerminalFailure,
} from './processing.persistence.js';

export class DocumentProcessingService {
  private readonly deps: WorkerDeps;

  constructor(deps: WorkerDeps = defaultWorkerDeps) {
    this.deps = deps;
  }
  async #runRecipe(
    deps: WorkerDeps,
    data: MediaJobData,
    job: ProcessingJob,
    tracker: ProcessingTracker,
  ) {
    const claim = await tracker.stage('recipe.claim', () =>
      claimRecipeGroup(deps, data),
    );
    if (!claim) {
      tracker.emit({ outcome: 'skipped', reason: 'no_work' });
      return undefined;
    }
    const { current, recipe } = claim;
    tracker.setDocumentId(current.documentId);
    const captured = captureGroupSources(deps, current);
    const completed =
      recipe.status === 'verified' || recipe.status === 'unverified';
    const save = completed
      ? undefined
      : await prepareRecipe(
          { ...deps, getObjectBytes: captured.getObjectBytes },
          current,
          job,
          tracker,
        );
    const sources = save
      ? await tracker.stage('recipe.preview', () => captured.previews())
      : current.sources;
    return tracker.stage('recipe.commit', () =>
      processGroup(
        deps,
        data,
        async (transactionDeps) => {
          await save?.(transactionDeps);
        },
        {
          current,
          sources,
          attempt: job.attemptsStarted,
          jobRunId: job.jobRunId,
        },
      ),
    );
  }

  async #runReceipt(
    deps: WorkerDeps,
    data: MediaJobData,
    job: ProcessingJob,
    tracker: ProcessingTracker,
  ) {
    const claim = await tracker.stage('receipt.claim', () =>
      claimReceiptGroup(deps, data, env.RECEIPT_PROCESSING_TIMEOUT_MS),
    );
    if (!claim) {
      tracker.emit({ outcome: 'skipped', reason: 'no_work' });
      return undefined;
    }
    const { current, startedAt, deadline } = claim;
    tracker.setDocumentId(current.documentId);
    try {
      const shop = await recipeShop(deps, data.shopId);
      if (!shop) {
        tracker.emit({ outcome: 'skipped', reason: 'resource_not_found' });
        return undefined;
      }
      const captured = captureGroupSources(deps, current);
      const save = await prepareReceipt(
        { ...deps, getObjectBytes: captured.getObjectBytes },
        current,
        job,
        startedAt,
        deadline,
        shop.countryCode,
        tracker,
      );
      const sources = await tracker.stage('receipt.preview', () =>
        captured.previews(),
      );
      return await tracker.stage('receipt.commit', () =>
        processGroup(deps, data, save, {
          current,
          sources,
          receiptStartedAt: startedAt,
          attempt: job.attemptsStarted,
          jobRunId: job.jobRunId,
        }),
      );
    } catch (error) {
      throw new ReceiptAttemptFailure(startedAt, error);
    }
  }

  async run(data: MediaJobData, job: ProcessingJob) {
    const effects: CommitEffect[] = [];
    const deps: WorkerDeps = {
      ...this.deps,
      afterCommit: (effect) => {
        effects.push(effect);
      },
    };
    const tracker = new ProcessingTracker({
      kind: data.kind,
      shopId: data.shopId,
      uploadId: data.uploadId,
      userId: data.uploadedBy ?? undefined,
      jobRunId: job.jobRunId,
      evidence: job.evidence,
    });
    const commitStage =
      data.kind === 'receipt' ? 'receipt.commit' : 'recipe.commit';

    try {
      const groupResult =
        data.kind === 'recipe'
          ? await this.#runRecipe(deps, data, job, tracker)
          : await this.#runReceipt(deps, data, job, tracker);
      if (!groupResult) return 'skipped';
      if (!groupResult.executed) {
        tracker.emit({ outcome: 'skipped', reason: 'stale_attempt' });
        return 'skipped';
      }
      for (const effect of effects) await effect();
      if (groupResult.settlement.outcome === 'committed') {
        tracker.emit({
          outcome: 'success',
          reason: 'none',
          documentState: 'completed',
          quotaOutcome: 'committed',
        });
      } else {
        tracker.emit({
          outcome: 'unknown',
          reason: 'commit_unconfirmed',
          documentState: 'unknown',
          quotaOutcome: 'unknown',
        });
      }
      return 'completed';
    } catch (error) {
      const cause =
        error instanceof ReceiptAttemptFailure ? error.cause : error;
      const isTimeout =
        cause instanceof ExtractionTimeoutError ||
        (cause instanceof Error && cause.message.includes('deadline exceeded'));
      const failedAtCommit = tracker.failedStage === commitStage;
      tracker.emit({
        outcome: 'failure',
        reason: isTimeout
          ? 'timeout'
          : failedAtCommit
            ? 'transaction_failed'
            : 'unexpected_error',
        documentState: failedAtCommit ? 'unknown' : 'processing',
        quotaOutcome: failedAtCommit ? 'unknown' : 'reserved',
        error: cause,
      });
      throw error;
    }
  }
}
