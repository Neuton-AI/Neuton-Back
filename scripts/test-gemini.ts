import { extractReceipt } from '../src/lib/gemini.js';
import { httpStatus, isPermanentError } from '../src/lib/jobErrors.js';
import { DEFAULT_JOB_OPTIONS } from '../src/lib/queue.js';

const RECEIPT_PNG = Buffer.from(
  `iVBORw0KGgoAAAANSUhEUgAAAGQAAABGCAYAAADIwUeNAAAAWklEQVR42u3BAQ0AAADCoPdPbQ8H
   FAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
   AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgH94AWZsAAAAASUVORK5CYII=`,
  'base64',
);

const JOB_ATTEMPTS = DEFAULT_JOB_OPTIONS.attempts ?? 1;
const JOB_BACKOFF_BASE_MS =
  typeof DEFAULT_JOB_OPTIONS.backoff === 'object'
    ? (DEFAULT_JOB_OPTIONS.backoff.delay ?? 0)
    : 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  process.stdout.write('--- Gemini: receipt extraction ---\n');
  process.stdout.write(
    `test image: ${RECEIPT_PNG.byteLength} bytes, blank PNG\n`,
  );
  process.stdout.write(
    `retrying as BullMQ would: ${JOB_ATTEMPTS} job attempts, ` +
      `${JOB_BACKOFF_BASE_MS / 1000}s exponential backoff\n` +
      '\n',
  );

  let lastError: unknown = null;

  for (let attempt = 1; attempt <= JOB_ATTEMPTS; attempt += 1) {
    const startedAt = Date.now();
    try {
      const extraction = await extractReceipt({
        mimeType: 'image/png',
        data: RECEIPT_PNG.toString('base64'),
      });
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

      process.stdout.write(
        `ok   job attempt ${attempt} responded in ${elapsed}s\n`,
      );
      process.stdout.write(
        `     merchant:  ${extraction?.merchantName ?? '(null)'}\n`,
      );
      process.stdout.write(
        `     date:      ${extraction?.receiptDate ?? '(null)'}\n`,
      );
      process.stdout.write(
        `     total:     ${extraction?.totalAmount ?? '(null)'}\n`,
      );
      process.stdout.write(
        `     currency:  ${extraction?.currency ?? '(null)'}\n`,
      );
      process.stdout.write(
        `     items:     ${extraction?.items.length ?? 0}\n`,
      );
      for (const item of (extraction?.items ?? []).slice(0, 5)) {
        process.stdout.write(
          `       - ${item.rawName} x${item.quantity ?? '?'} @ ${item.unitPrice ?? '?'}\n`,
        );
      }

      if (!extraction || extraction.items.length === 0) {
        process.stdout.write(
          '\nnote: blank image produced zero items, which is the correct extraction.\n',
        );
      }

      process.stdout.write('\nGemini integration: PASS\n');
      return;
    } catch (error) {
      lastError = error;
      const status = httpStatus(error);
      const message = error instanceof Error ? error.message : String(error);

      process.stdout.write(
        `warn job attempt ${attempt} failed${status ? ` [${status}]` : ''}: ${message.split('\n')[0] ?? ''}\n`,
      );

      if (isPermanentError(error)) {
        console.error(
          `\nGemini integration: FAIL (permanent error, ${String(status)})`,
        );
        process.exitCode = 1;
        return;
      }
      if (attempt < JOB_ATTEMPTS) {
        const delay = JOB_BACKOFF_BASE_MS * 2 ** (attempt - 1);
        process.stdout.write(
          `     retrying in ${(delay / 1000).toFixed(0)}s\n`,
        );
        await sleep(delay);
      }
    }
  }

  console.error(
    `\nGemini integration: FAIL after ${JOB_ATTEMPTS} job attempts`,
  );
  console.error(
    lastError instanceof Error ? lastError.message : String(lastError),
  );
  process.exitCode = 1;
}

await main();
process.exit(process.exitCode ?? 0);
