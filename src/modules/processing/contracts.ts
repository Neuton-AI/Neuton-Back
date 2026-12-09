import type { UploadSource } from '../../db/schema/uploads.js';
import type { MediaJobData } from '../../lib/queue.js';

/** Queue-independent progress/correlation port used by document application services. */
export interface ProcessingJob {
  id?: string;
  updateProgress(value: number): Promise<unknown>;
}
export type ProcessingDocument = MediaJobData & { documentId: string; sources: UploadSource[] };
