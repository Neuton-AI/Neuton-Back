import { type Database, db } from '../../db/client.js';
import type { SourcePreview, UploadSource } from '../../db/schema/uploads.js';
import { env } from '../../env.js';
import {
  createDocumentPreview,
  previewStoragePath,
} from '../../lib/documentPreviews.js';
import { badRequest } from '../../lib/errors.js';
import {
  type DocumentInput,
  extractReceipt,
  extractRecipe,
} from '../../lib/gemini.js';
import { workerLogger } from '../../lib/logger/index.js';
import type { MediaJobData } from '../../lib/queue.js';
import { convertRecipeToBaseUnits } from '../../lib/recipeConversion.js';
import { prepareRecipeFallbackPrices } from '../../lib/recipePriceFallback.js';
import { getObjectBytes, putPreviewBytes } from '../../lib/storage.js';
import { setUnitsData } from '../../lib/supermarket/conversion.js';
import {
  enrichReciptItems,
  searchProductForCountry,
} from '../../lib/supermarket/product-search.js';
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
) {
  const logContext = jobLogContext(data, job);
  const jobLogger = workerLogger.child(logContext);
  const document = await loadDocumentInput(deps, data);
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

  const extraction = await deps.extractReceipt(document, logContext);
  checkDeadline(deadline);

  if (!extraction) {
    throw new Error('Gemini returned no parsable receipt extraction');
  }

  const receiptItemsWithEnrichment = await enrichReciptItems(
    extraction,
    deps.searchProductForCountry(countryCode),
  );
  const itemsWithUnitsAmounts = setUnitsData(receiptItemsWithEnrichment);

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
) {
  const logContext = jobLogContext(data, job);
  const jobLogger = workerLogger.child(logContext);
  const document = await loadDocumentInput(deps, data);
  const extraction = await deps.extractRecipe(document, logContext);

  if (!extraction?.name) {
    throw new Error('Gemini returned no parsable recipe extraction');
  }

  const convertedRecipe = convertRecipeToBaseUnits(extraction);

  const shop = await recipeShop(deps, data.shopId);
  if (!shop) return;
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
  async run(data: MediaJobData, job: ProcessingJob) {
    const effects: CommitEffect[] = [];
    const deps: WorkerDeps = {
      ...this.deps,
      afterCommit: (effect) => {
        effects.push(effect);
      },
    };
    if (data.kind === 'recipe') {
      const claim = await claimRecipeGroup(deps, data);
      if (!claim) return 'skipped';
      const { current, recipe } = claim;
      const captured = captureGroupSources(deps, current);
      const completed =
        recipe.status === 'verified' || recipe.status === 'unverified';
      const save = completed
        ? undefined
        : await prepareRecipe(
            { ...deps, getObjectBytes: captured.getObjectBytes },
            current,
            job,
          );
      const sources = save ? await captured.previews() : current.sources;
      await processGroup(
        deps,
        data,
        async (transactionDeps) => {
          await save?.(transactionDeps);
        },
        { current, sources, attempt: job.attemptsStarted },
      );
    } else {
      const claim = await claimReceiptGroup(
        deps,
        data,
        env.RECEIPT_PROCESSING_TIMEOUT_MS,
      );
      if (!claim) return 'skipped';
      const { current, startedAt, deadline } = claim;
      try {
        const shop = await recipeShop(deps, data.shopId);
        if (!shop) return 'skipped';
        const captured = captureGroupSources(deps, current);
        const save = await prepareReceipt(
          { ...deps, getObjectBytes: captured.getObjectBytes },
          current,
          job,
          startedAt,
          deadline,
          shop.countryCode,
        );
        const sources = await captured.previews();
        await processGroup(deps, data, save, {
          current,
          sources,
          receiptStartedAt: startedAt,
          attempt: job.attemptsStarted,
        });
      } catch (error) {
        throw new ReceiptAttemptFailure(startedAt, error);
      }
    }
    for (const effect of effects) await effect();
    return 'completed';
  }
}
