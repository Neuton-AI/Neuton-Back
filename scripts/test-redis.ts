import { randomUUID } from 'node:crypto';
import {
  enqueueMediaJob,
  getMediaQueue,
  QUEUE_NAME,
} from '../src/lib/queue.js';

async function main() {
  const shopId = '00000000-0000-0000-0000-00000000ff02';
  process.stdout.write('--- Redis/BullMQ ---\n');

  const queue = getMediaQueue();
  const counts = await queue.getJobCounts(
    'wait',
    'active',
    'completed',
    'failed',
  );
  process.stdout.write(
    `queue "${QUEUE_NAME}" existing counts: ${JSON.stringify(counts)}\n`,
  );

  const queued = await enqueueMediaJob({
    uploadId: randomUUID(),
    shopId,
    uploadedBy: null,
    kind: 'receipt',
    storagePath: `${shopId}/receipts/redis-only-check.png`,
    contentType: 'image/png',
    originalFilename: 'redis-only-check.png',
  });

  if (!queued.queued)
    throw new Error(`enqueue failed: ${queued.reason ?? 'unknown reason'}`);
  if (queued.jobId === null)
    throw new Error('The queue did not return a job ID');
  process.stdout.write(`ok   enqueued job ${queued.jobId}\n`);

  const job = await queue.getJob(queued.jobId);
  if (!job) throw new Error(`job ${queued.jobId} not retrievable from Redis`);
  const state = await job.getState();
  process.stdout.write(
    `ok   fetched from Redis: name="${job.name}" state="${state}"\n`,
  );
  process.stdout.write(`     payload: ${JSON.stringify(job.data)}\n`);

  const after = await queue.getJobCounts(
    'wait',
    'active',
    'completed',
    'failed',
  );
  process.stdout.write(`     counts after enqueue: ${JSON.stringify(after)}\n`);

  await job.remove();
  process.stdout.write('ok   job removed\n');
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(
      `\nREDIS CHECK FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
