import { db, type Database } from '../../db/client.js';
import type { MediaJobData } from '../../lib/queue.js';
import { getObjectBytes, putPreviewBytes } from '../../lib/storage.js';
import { badRequest } from '../../lib/errors.js';
import { createDocumentPreview, previewStoragePath } from '../../lib/documentPreviews.js';
import type { SourcePreview, UploadSource } from '../../db/schema/uploads.js';
import {
  extractReceipt,
  extractRecipe,
  type DocumentInput,
} from '../../lib/gemini.js';
import { env } from '../../env.js';
import { workerLogger } from '../../lib/logger/index.js';
import {
  enrichReciptItems,
  searchProductForCountry,
} from '../../lib/supermarket/product-search.js';
import { convertRecipeToBaseUnits } from '../../lib/recipeConversion.js';
import { prepareRecipeFallbackPrices } from '../../lib/recipePriceFallback.js';
import { setUnitsData } from '../../lib/supermarket/conversion.js';
import type { ProcessingDocument, ProcessingJob } from './contracts.js';
import {
  startReceipt,
  updateReceiptProgress,
  saveReceipt,
  claimRecipe,
  claimRecipeGroup,
  captureGroupSources,
  recipeShop,
  recipeLinks,
  saveRecipe,
  committedLog,
  processGroup,
} from './processing.persistence.js';
function jobLogContext(data: MediaJobData, job: ProcessingJob) {
  return {
    entryPoint: 'worker',
    requestId: job.id,
    jobId: job.id,
    kind: data.kind,
    shopId: data.shopId,
    userId: data.uploadedBy ?? undefined,
    traceId: data.traceId,
  };
}

/**
 * Collaborators each job handler reaches for. Injected so the handlers can be
 * exercised without a live Postgres, an R2 bucket or a Gemini key; production
 * always passes `defaultWorkerDeps`.
 */
export interface WorkerDeps {
  afterCommit?: (effect: () => Promise<void>) => void;
  db: Database;
  getObjectBytes: (key: string) => Promise<Uint8Array>;
  extractReceipt: typeof extractReceipt;
  extractRecipe: typeof extractRecipe;
  searchProductForCountry: typeof searchProductForCountry;
  createSourcePreview?: (source: UploadSource, bytes: Uint8Array) => Promise<SourcePreview>;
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
    return { storagePath, contentType: 'image/webp', width: preview.width, height: preview.height };
  },
};

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Download all parts before extraction; a missing later part never yields a partial document. */
export async function loadDocumentInput(
  deps: Pick<WorkerDeps, 'getObjectBytes'>,
  { sources, shopId }: Pick<ProcessingDocument, 'sources' | 'shopId'>,
): Promise<DocumentInput> {
  if (sources.some((source) => typeof source.storagePath !== 'string' || !source.storagePath.startsWith(`${shopId}/`))) {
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

function checkDeadline(deadline: Date | null): void {
  if (deadline && new Date() > deadline) {
    throw new Error('Processing deadline exceeded');
  }
}

export async function processReceipt(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
) {
  const shop = await recipeShop(deps, data.shopId);
  if (!shop) return;
  const jobLogger = workerLogger.child(jobLogContext(data, job));
  const startedAt = new Date();
  const deadline = new Date(
    startedAt.getTime() + env.RECEIPT_PROCESSING_TIMEOUT_MS,
  );

  await startReceipt(deps, data, startedAt, deadline);
  const document = await loadDocumentInput(deps, data);
  checkDeadline(deadline);

  await updateReceiptProgress(
    deps,
    data.shopId,
    data.documentId,
    'extracting',
    'Extracting receipt data with AI',
  );
  await job.updateProgress(10);

  const extraction = await deps.extractReceipt(
    document,
    jobLogContext(data, job),
  );
  checkDeadline(deadline);

  if (!extraction) {
    throw new Error('Gemini returned no parsable receipt extraction');
  }

  const receiptItemsWithEnrichment = await enrichReciptItems(extraction, deps.searchProductForCountry(shop.countryCode));
  const itemsWithUnitsAmounts = setUnitsData(receiptItemsWithEnrichment);

  await updateReceiptProgress(
    deps,
    data.shopId,
    data.documentId,
    'validating',
    'Validating extracted data',
  );
  await job.updateProgress(30);
  if (!(await recipeShop(deps, data.shopId))) return;

  await saveReceipt(
    deps,
    data,
    job,
    deadline,
    extraction,
    itemsWithUnitsAmounts,
  );
  committedLog(
    deps,
    jobLogger,
    { items: extraction.items.length },
    'receipt extracted, awaiting verification',
  );
}

export async function processRecipe(
  deps: WorkerDeps,
  data: ProcessingDocument,
  job: ProcessingJob,
) {
  if (!(await recipeShop(deps, data.shopId))) return;
  const existingRecipe = await claimRecipe(deps, data);
  if (existingRecipe.status === 'unverified' || existingRecipe.status === 'verified') return;
  const save = await prepareRecipe(deps, data, job);
  await save?.(deps);
}

async function prepareRecipe(deps: WorkerDeps, data: ProcessingDocument, job: ProcessingJob) {
  const jobLogger = workerLogger.child(jobLogContext(data, job));
  const document = await loadDocumentInput(deps, data);
  const extraction = await deps.extractRecipe(
    document,
    jobLogContext(data, job),
  );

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

  return (transactionDeps: WorkerDeps) => saveRecipe(
    transactionDeps,
    data,
    extraction,
    convertedRecipe,
    linkedIngredientIds,
    fallbackPrices,
    shop,
    jobLogger,
  );
}

/**
 * Records the terminal failure on the receipt/recipe row. Without this the UI polls
 * `/receipts/:id/status` or `/recipes/:id` forever on "processing" with no error to show.
 * Only fires once BullMQ has exhausted attempts, so transient failures stay
 * invisible to the shop.
 */
export { recordTerminalFailure } from './processing.persistence.js';
export { findOrCreateInventoryItem } from './processing.persistence.js';

export class DocumentProcessingService {
  constructor(private readonly deps: WorkerDeps = defaultWorkerDeps) {}
  async run(data: MediaJobData, job: ProcessingJob) {
    const effects: Array<() => Promise<void>> = [];
    const deps: WorkerDeps = { ...this.deps, afterCommit: (effect) => { effects.push(effect); } };
    if (data.kind === 'recipe') {
      const claim = await claimRecipeGroup(deps, data);
      if (!claim) return;
      const { current, recipe } = claim;
      const captured = captureGroupSources(deps, current);
      const completed = recipe.status === 'verified' || recipe.status === 'unverified';
      const save = completed ? undefined : await prepareRecipe({ ...deps, getObjectBytes: captured.getObjectBytes }, current, job);
      const sources = save ? await captured.previews() : current.sources;
      await processGroup(deps, data, async (transactionDeps) => { await save?.(transactionDeps); }, { current, sources });
    } else if (data.kind === 'receipt') {
      await processGroup(deps, data, (transactionDeps, current) => processReceipt(transactionDeps, current, job));
    } else {
      throw new Error('Unsupported document kind');
    }
    for (const effect of effects) await effect();
  }
}
