import type { UploadSource } from '../../db/schema/uploads.js';
import type { MediaJobData } from '../../lib/queue.js';

export interface ProcessingAttemptEvidence {
  receiptId?: string;
  recipeId?: string;
  lastCompletedStage?: string;
  failedStage?: string;
  failurePersisted?: boolean;
  quotaOutcome?: 'reserved' | 'committed' | 'released' | 'unknown';
}

export interface ProcessingJob {
  jobRunId?: string;
  attemptsStarted?: number;
  evidence?: ProcessingAttemptEvidence;
  updateProgress(value: number): Promise<unknown>;
}
export type ProcessingDocument = MediaJobData & {
  documentId: string;
  sources: UploadSource[];
};

export class ReceiptAttemptFailure extends Error {
  readonly startedAt: Date;
  override readonly cause: unknown;

  constructor(startedAt: Date, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.startedAt = startedAt;
    this.cause = cause;
  }
}
