import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { observeDependencyCall } from '../telemetry/dependency.js';
import { tooLarge } from './errors.js';

const MAX_CONCURRENT_HEIC_DECODES = 2;
const HEIC_DECODE_TIMEOUT_MS = 15_000;
const HEIC_WORKER_MAX_HEAP_MB = 256;

const load = createRequire(import.meta.url);
const wasmBundlePath = load.resolve('libheif-js/wasm-bundle');

let activeDecodes = 0;
const waitQueue: Array<() => void> = [];

function acquireDecodeSlot(): Promise<void> {
  if (activeDecodes < MAX_CONCURRENT_HEIC_DECODES) {
    activeDecodes += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeDecodes += 1;
      resolve();
    });
  });
}

function releaseDecodeSlot(): void {
  activeDecodes = Math.max(0, activeDecodes - 1);
  const next = waitQueue.shift();
  if (next) next();
}

const HEIC_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const decoder = require(workerData.wasmBundlePath);
const bytes = new Uint8Array(workerData.bytes);
const maxPixels = workerData.maxPixels;
const context = decoder.heif_context_alloc();
try {
  decoder.heif_context_set_maximum_image_size_limit(context, Math.ceil(Math.sqrt(maxPixels)));
  if (decoder.heif_context_read_from_memory(context, bytes).code.value !== 0) {
    throw new Error('Unable to read HEIC container');
  }
  const handle = decoder.heif_context_get_primary_image_handle(context);
  if (!handle) {
    throw new Error('HEIC is missing its primary image');
  }
  try {
    const width = decoder.heif_image_handle_get_width(handle);
    const height = decoder.heif_image_handle_get_height(handle);
    if (width <= 0 || height <= 0) {
      throw new Error('Invalid HEIC image dimensions');
    }
    if (width * height > maxPixels) {
      const error = new Error('Choose a photo no larger than 40 megapixels.');
      error.code = 'TOO_LARGE';
      throw error;
    }
    const decoded = decoder.heif_js_decode_image2(
      handle,
      decoder.heif_colorspace.heif_colorspace_RGB,
      decoder.heif_chroma.heif_chroma_interleaved_RGBA,
    );
    if (!decoded.image) {
      throw new Error('Unable to decode HEIC image');
    }
    try {
      const plane = decoded.channels && decoded.channels[0];
      const rowBytes = width * 4;
      if (
        !plane ||
        plane.width !== width ||
        plane.height !== height ||
        plane.stride < rowBytes ||
        plane.data.length < plane.stride * height
      ) {
        throw new Error('Unexpected HEIC pixel layout');
      }
      const pixels = new Uint8Array(rowBytes * height);
      for (let row = 0; row < height; row++) {
        const offset = row * plane.stride;
        pixels.set(plane.data.subarray(offset, offset + rowBytes), row * rowBytes);
      }
      parentPort.postMessage({ ok: true, width, height, buffer: pixels.buffer }, [pixels.buffer]);
    } finally {
      decoder.heif_image_release(decoded.image);
    }
  } finally {
    decoder.heif_image_handle_release(handle);
  }
} catch (error) {
  parentPort.postMessage({
    ok: false,
    code: error && error.code ? String(error.code) : 'DECODE_FAILED',
    message: error instanceof Error ? error.message : 'Unable to decode HEIC image',
  });
} finally {
  decoder.heif_context_free(context);
}
`;

interface WorkerSuccess {
  ok: true;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

interface WorkerFailure {
  ok: false;
  code: string;
  message: string;
}

export async function decodeHeic(
  bytes: Uint8Array,
  maxPixels: number,
): Promise<{ pixels: Uint8Array; width: number; height: number }> {
  return observeDependencyCall(
    {
      dependency: 'document_conversion',
      provider: 'libheif',
      operation: 'document.convert',
      attempt: 1,
      technology: 'wasm',
    },
    async (setMetadata) => {
      await acquireDecodeSlot();
      try {
        return await new Promise((resolve, reject) => {
          const worker = new Worker(HEIC_WORKER_SCRIPT, {
            eval: true,
            workerData: { bytes, maxPixels, wasmBundlePath },
            resourceLimits: { maxOldGenerationSizeMb: HEIC_WORKER_MAX_HEAP_MB },
          });
          const terminate = () => {
            void worker.terminate().catch(() => undefined);
          };
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            terminate();
            setMetadata({
              outcome: 'failure',
              reason: 'timeout',
              retryable: true,
            });
            reject(new Error('HEIC decode timed out'));
          }, HEIC_DECODE_TIMEOUT_MS);
          timer.unref();

          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            terminate();
            fn();
          };

          worker.once('message', (result: WorkerSuccess | WorkerFailure) => {
            finish(() => {
              if (result.ok) {
                resolve({
                  pixels: new Uint8Array(result.buffer),
                  width: result.width,
                  height: result.height,
                });
                return;
              }
              if (result.code === 'TOO_LARGE') {
                setMetadata({
                  outcome: 'rejected',
                  reason: 'invalid_input',
                  retryable: false,
                });
                reject(tooLarge(result.message));
                return;
              }
              setMetadata({
                outcome: 'rejected',
                reason: 'invalid_document',
                retryable: false,
              });
              reject(new Error(result.message));
            });
          });

          worker.once('error', (error) => {
            finish(() => {
              setMetadata({
                outcome: 'failure',
                reason: 'unexpected_error',
                retryable: false,
              });
              reject(error);
            });
          });

          worker.once('exit', (code) => {
            if (settled) return;
            finish(() => {
              setMetadata({
                outcome: 'failure',
                reason: 'unexpected_error',
                retryable: false,
              });
              reject(
                new Error(`HEIC worker exited unexpectedly with code ${code}`),
              );
            });
          });
        });
      } finally {
        releaseDecodeSlot();
      }
    },
  );
}
