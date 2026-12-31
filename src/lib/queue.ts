import {
  context,
  defaultTextMapGetter,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { type JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { MediaKind } from '../db/schema/enums.js';
import { env } from '../env.js';
import { observeDependencyCall } from '../telemetry/dependency.js';
import { HttpTraceContextPropagator } from '../telemetry/http-propagation.js';
import { SAMPLING_CLASS } from '../telemetry/sampling.js';

export const QUEUE_NAME = 'neuton-media';
const queuePropagation = new HttpTraceContextPropagator();

function activeTraceparent(): string | undefined {
  let traceparent: string | undefined;
  queuePropagation.inject(context.active(), undefined, {
    set(_carrier, name, value) {
      if (name === 'traceparent') traceparent = value;
    },
  });
  return traceparent;
}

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
  traceparent?: string;
}

export type ReceivedMediaJob = Omit<
  MediaJobData,
  'kind' | 'uploadId' | 'quotaLeaseToken'
> & {
  kind: string;
  uploadId?: string;
  quotaLeaseToken?: string;
};

export function observeMediaJob<T>(
  traceparent: unknown,
  process: () => Promise<T>,
): Promise<T> {
  const parent =
    typeof traceparent === 'string' &&
    traceparent.length === 55 &&
    traceparent.startsWith('00-')
      ? queuePropagation.extract(
          ROOT_CONTEXT,
          { traceparent },
          defaultTextMapGetter,
        )
      : ROOT_CONTEXT;
  return trace.getTracer('neuton.queue').startActiveSpan(
    'media.process',
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        [SAMPLING_CLASS]: 'critical',
        'messaging.system': 'bullmq',
        'messaging.destination.name': QUEUE_NAME,
      },
    },
    parent,
    async (span) => {
      try {
        return await process();
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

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
  return observeDependencyCall(
    {
      dependency: 'media_queue',
      provider: 'redis',
      operation: 'media.enqueue',
      technology: 'redis',
      spanKind: SpanKind.PRODUCER,
      attempt: 1,
      context: { uploadId: data.uploadId, shopId: data.shopId },
    },
    () => dispatchMediaJob(mediaQueue, data),
  );
}

async function dispatchMediaJob(
  mediaQueue: Pick<Queue<MediaJobData>, 'getJob' | 'add'>,
  data: MediaJobData,
): Promise<EnqueueResult> {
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
  const traceparent = activeTraceparent();
  const job = await mediaQueue.add(
    data.kind,
    {
      uploadId: data.uploadId,
      quotaLeaseToken: data.quotaLeaseToken,
      shopId: data.shopId,
      uploadedBy: data.uploadedBy,
      kind: data.kind,
      ...(traceparent && { traceparent }),
    },
    { jobId },
  );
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
