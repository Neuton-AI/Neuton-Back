import { AsyncLocalStorage } from 'node:async_hooks';
import { context, SpanStatusCode, TraceFlags, trace } from '@opentelemetry/api';
import type { MediaKind } from '../db/schema/enums.js';
import { getSafeErrorDiagnostics } from '../lib/logger/diagnostics.js';
import {
  iso4217MinorUnits,
  type TelemetryEventInput,
  type TrustedContext,
} from '../lib/logger/events.js';
import { workerLogger } from '../lib/logger/index.js';
import type { ProcessingAttemptEvidence } from '../modules/processing/contracts.js';

export type ReceiptProcessingStage =
  | 'receipt.claim'
  | 'receipt.download'
  | 'receipt.extract'
  | 'receipt.enrich'
  | 'receipt.normalize'
  | 'receipt.preview'
  | 'receipt.commit'
  | 'receipt.failure';

export type RecipeProcessingStage =
  | 'recipe.claim'
  | 'recipe.download'
  | 'recipe.extract'
  | 'recipe.normalize'
  | 'recipe.enrich'
  | 'recipe.preview'
  | 'recipe.commit'
  | 'recipe.failure';

export type ProcessingStage = ReceiptProcessingStage | RecipeProcessingStage;

type DocumentProcessingEvent = Extract<
  TelemetryEventInput,
  { event: 'document_processing_completed' }
>;
type DocumentState = NonNullable<DocumentProcessingEvent['documentState']>;
type QuotaOutcome = NonNullable<DocumentProcessingEvent['quotaOutcome']>;

interface FallbackTracker {
  fallback: boolean;
}

const fallbackScope = new AsyncLocalStorage<FallbackTracker>();

export function recordProcessingFallback(): void {
  const tracker = fallbackScope.getStore();
  if (tracker) tracker.fallback = true;
}

export function normalizeReceiptTotal(
  totalAmount: number | null | undefined,
  currency: string | null | undefined,
):
  | {
      totalAmountMinor: number;
      currency: string;
      currencyMinorUnits: number;
    }
  | undefined {
  if (
    typeof totalAmount !== 'number' ||
    !Number.isFinite(totalAmount) ||
    typeof currency !== 'string'
  ) {
    return undefined;
  }
  const normalizedCurrency = currency.trim().toUpperCase();
  const minorUnits = iso4217MinorUnits.get(normalizedCurrency);
  if (minorUnits === undefined) return undefined;
  const minor = Math.round(totalAmount * 10 ** minorUnits);
  if (!Number.isSafeInteger(minor)) return undefined;
  return {
    totalAmountMinor: minor,
    currency: normalizedCurrency,
    currencyMinorUnits: minorUnits,
  };
}

export interface ProcessingTrackerOptions {
  kind: MediaKind;
  shopId: string;
  uploadId: string;
  userId?: string;
  jobRunId?: string;
  evidence?: ProcessingAttemptEvidence;
}

export class ProcessingTracker {
  readonly #startedAt = performance.now();
  readonly #kind: MediaKind;
  readonly #shopId: string;
  readonly #uploadId: string;
  readonly #userId?: string;
  readonly #jobRunId?: string;
  readonly #evidence?: ProcessingAttemptEvidence;
  readonly #fallback: FallbackTracker = { fallback: false };

  #documentId?: string;
  #lastCompletedStage?: ProcessingStage;
  #failedStage?: ProcessingStage;
  #itemCount?: number;
  #matchedItemCount?: number;
  #unmatchedItemCount?: number;
  #receiptTotal?: {
    totalAmountMinor: number;
    currency: string;
    currencyMinorUnits: number;
  };

  constructor(options: ProcessingTrackerOptions) {
    this.#kind = options.kind;
    this.#shopId = options.shopId;
    this.#uploadId = options.uploadId;
    this.#userId = options.userId;
    this.#jobRunId = options.jobRunId;
    this.#evidence = options.evidence;
  }

  get operation(): 'receipt.process' | 'recipe.process' {
    return this.#kind === 'receipt' ? 'receipt.process' : 'recipe.process';
  }

  get documentId(): string | undefined {
    return this.#documentId;
  }

  get lastCompletedStage(): ProcessingStage | undefined {
    return this.#lastCompletedStage;
  }

  get failedStage(): ProcessingStage | undefined {
    return this.#failedStage;
  }

  setDocumentId(id: string): void {
    this.#documentId = id;
    if (this.#evidence) {
      if (this.#kind === 'receipt') this.#evidence.receiptId = id;
      else this.#evidence.recipeId = id;
    }
  }

  setCounts(counts: {
    itemCount: number;
    matchedItemCount: number;
    unmatchedItemCount: number;
  }): void {
    this.#itemCount = counts.itemCount;
    this.#matchedItemCount = counts.matchedItemCount;
    this.#unmatchedItemCount = counts.unmatchedItemCount;
  }

  setReceiptTotal(
    totalAmount: number | null | undefined,
    currency: string | null | undefined,
  ): void {
    if (this.#kind !== 'receipt') return;
    this.#receiptTotal = normalizeReceiptTotal(totalAmount, currency);
  }

  async stage<T>(name: ProcessingStage, fn: () => Promise<T> | T): Promise<T> {
    const parent = context.active();
    const current = trace.getSpanContext(parent);
    const span =
      current && (current.traceFlags & TraceFlags.SAMPLED) !== 0
        ? trace.getTracer('neuton.processing').startSpan(name, {}, parent)
        : undefined;
    const scoped = span ? trace.setSpan(parent, span) : parent;
    try {
      const result = await context.with(scoped, () =>
        fallbackScope.run(this.#fallback, () => fn()),
      );
      this.#lastCompletedStage = name;
      if (this.#evidence) this.#evidence.lastCompletedStage = name;
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      if (!this.#failedStage) {
        this.#failedStage = name;
        if (this.#evidence) this.#evidence.failedStage = name;
      }
      span?.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      try {
        span?.end();
      } catch {
        void 0;
      }
    }
  }

  emit(params: {
    outcome: DocumentProcessingEvent['outcome'];
    reason?: DocumentProcessingEvent['reason'];
    documentState?: DocumentState;
    failurePersisted?: boolean;
    quotaOutcome?: QuotaOutcome;
    error?: unknown;
  }): void {
    if (this.#evidence) {
      if (params.failurePersisted !== undefined) {
        this.#evidence.failurePersisted = params.failurePersisted;
      }
      if (params.quotaOutcome !== undefined) {
        this.#evidence.quotaOutcome = params.quotaOutcome;
      }
    }
    const level: 'info' | 'warn' | 'error' =
      params.outcome === 'failure'
        ? 'error'
        : params.outcome === 'unknown' || params.outcome === 'degraded'
          ? 'warn'
          : 'info';
    const correlation: TrustedContext = {
      shopId: this.#shopId,
      uploadId: this.#uploadId,
      userId: this.#userId,
      jobRunId: this.#jobRunId,
      ...(this.#documentId
        ? this.#kind === 'receipt'
          ? { receiptId: this.#documentId }
          : { recipeId: this.#documentId }
        : {}),
    };
    const common = {
      event: 'document_processing_completed' as const,
      timestamp: new Date().toISOString(),
      level,
      operation: this.operation,
      durationMs: Math.max(0, performance.now() - this.#startedAt),
      outcome: params.outcome,
      reason: params.reason,
      stage: this.#failedStage,
      lastCompletedStage: this.#lastCompletedStage,
      documentState: params.documentState,
      itemCount: this.#itemCount,
      matchedItemCount: this.#matchedItemCount,
      unmatchedItemCount: this.#unmatchedItemCount,
      fallback: this.#fallback.fallback ? true : undefined,
      failurePersisted: params.failurePersisted,
      quotaOutcome: params.quotaOutcome,
      ...(params.error !== undefined &&
        getSafeErrorDiagnostics(params.error, { operation: this.operation })),
    };

    if (this.#kind === 'receipt') {
      workerLogger.event(
        {
          ...common,
          kind: 'receipt',
          ...(this.#receiptTotal ?? {}),
        },
        correlation,
      );
    } else {
      workerLogger.event(
        {
          ...common,
          kind: 'recipe',
        },
        correlation,
      );
    }
  }
}
