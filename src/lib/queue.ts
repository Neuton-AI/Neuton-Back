import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../env.js';
import type { UploadSource } from '../db/schema/uploads.js';
import type { MediaKind } from '../db/schema/enums.js';

export const QUEUE_NAME = 'neuton-media';

/**
 * Upstash requires TLS and forbids the blocking/`maxRetriesPerRequest` patterns
 * BullMQ needs, so connection options are explicit here.
 */
export function createRedisConnection(): Redis {
  return new Redis(env.UPSTASH_REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    tls: env.UPSTASH_REDIS_URL.startsWith('rediss://') ? {} : undefined,
  });
}

export interface MediaJobData {
  uploadId?: string;
  quotaLeaseToken?: string;
  sources?: UploadSource[];
  shopId: string;
  uploadedBy: string | null;
  kind: MediaKind;
  storagePath: string | null;
  contentType: string;
  originalFilename: string | null;
  /** Correlation id of the API request that enqueued this job (issue #99). */
  traceId?: string;
}

/** Persisted queue entries can outlive the application that submitted them. */
export type ReceivedMediaJob = Omit<MediaJobData, 'kind'> & { kind: string };

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 2,
  backoff: { type: 'exponential', delay: 3_000 },
  removeOnComplete: { age: 60 * 60 * 24, count: 1_000 },
  removeOnFail: { age: 60 * 60 * 24 * 7 },
};

let queue: Queue<MediaJobData> | null = null;

export function getMediaQueue(): Queue<MediaJobData> {
  if (!queue) {
    queue = new Queue<MediaJobData>(QUEUE_NAME, {
      connection: createRedisConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return queue;
}

export interface EnqueueResult {
  queued: boolean;
  jobId: string | null;
  reason?: string;
}

export function mediaJobId(uploadId: string, quotaLeaseToken?: string) {
  return quotaLeaseToken ? `upload-${uploadId}-${quotaLeaseToken}` : `upload-${uploadId}`;
}

/** Stable group IDs make dispatch retries safe, including retrying a retained failed job. */
export async function enqueueMediaJobOn(
  mediaQueue: Pick<Queue<MediaJobData>, 'getJob' | 'add'>,
  data: MediaJobData,
): Promise<EnqueueResult> {
  if (!data.uploadId) throw new Error('Grouped uploadId is required for media jobs');
  const jobId = mediaJobId(data.uploadId, data.quotaLeaseToken);
  const existing = await mediaQueue.getJob(jobId);
  if (existing) {
    if (await existing.getState() === 'failed') await existing.retry();
    return { queued: true, jobId: String(existing.id) };
  }
  const job = await mediaQueue.add(data.kind, data, { jobId });
  return { queued: true, jobId: String(job.id) };
}

export async function enqueueMediaJob(data: MediaJobData): Promise<EnqueueResult> {
  if (!data.uploadId) throw new Error('Grouped uploadId is required for media jobs');
  try {
    return await enqueueMediaJobOn(getMediaQueue(), data);
  } catch (error) {
    if (env.QUEUE_OPTIONAL) {
      return { queued: false, jobId: null, reason: 'queue unavailable' };
    }
    throw error;
  }
}
