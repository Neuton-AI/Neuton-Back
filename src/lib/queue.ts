import { type JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { MediaKind } from '../db/schema/enums.js';
import { env } from '../env.js';

export const QUEUE_NAME = 'neuton-media';

export function createRedisConnection(): Redis {
  return new Redis(env.UPSTASH_REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    tls: env.UPSTASH_REDIS_URL.startsWith('rediss://') ? {} : undefined,
  });
}

export interface MediaJobData {
  uploadId: string;
  quotaLeaseToken: string;
  shopId: string;
  uploadedBy: string | null;
  kind: MediaKind;
  traceId?: string;
}

export type ReceivedMediaJob = Omit<
  MediaJobData,
  'kind' | 'uploadId' | 'quotaLeaseToken'
> & {
  kind: string;
  uploadId?: string;
  quotaLeaseToken?: string;
};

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

export type QueueDispatchOutcome =
  'queued' | 'reused' | 'retried' | 'unavailable';

export interface EnqueueResult {
  queued: boolean;
  jobId: string | null;
  dispatchOutcome?: QueueDispatchOutcome;
  reason?: string;
}

export function mediaJobId(uploadId: string, quotaLeaseToken: string) {
  return `upload-${uploadId}-${quotaLeaseToken}`;
}

export async function enqueueMediaJobOn(
  mediaQueue: Pick<Queue<MediaJobData>, 'getJob' | 'add'>,
  data: MediaJobData,
): Promise<EnqueueResult> {
  if (!data.uploadId || !data.quotaLeaseToken)
    throw new Error('Media jobs require an upload ID and quota reservation');
  const jobId = mediaJobId(data.uploadId, data.quotaLeaseToken);
  const existing = await mediaQueue.getJob(jobId);
  if (existing) {
    if ((await existing.getState()) === 'failed') {
      await existing.retry();
      return {
        queued: true,
        jobId: String(existing.id),
        dispatchOutcome: 'retried',
      };
    }
    return {
      queued: true,
      jobId: String(existing.id),
      dispatchOutcome: 'reused',
    };
  }
  const job = await mediaQueue.add(data.kind, data, { jobId });
  return { queued: true, jobId: String(job.id), dispatchOutcome: 'queued' };
}

export async function enqueueMediaJob(
  data: MediaJobData,
): Promise<EnqueueResult> {
  if (!data.uploadId || !data.quotaLeaseToken)
    throw new Error('Media jobs require an upload ID and quota reservation');
  try {
    return await enqueueMediaJobOn(getMediaQueue(), data);
  } catch (error) {
    if (env.QUEUE_OPTIONAL) {
      return {
        queued: false,
        jobId: null,
        dispatchOutcome: 'unavailable',
        reason: 'queue unavailable',
      };
    }
    throw error;
  }
}
