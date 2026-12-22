import type { UploadSource } from '../../db/schema/uploads.js';
import type { MediaJobData } from '../../lib/queue.js';

export interface ProcessingJob {
  id?: string;
  updateProgress(value: number): Promise<unknown>;
}
export type ProcessingDocument = MediaJobData & { documentId: string; sources: UploadSource[] };
