import sharp from 'sharp';
import { AppError, badRequest, tooLarge } from './errors.js';
import { decodeHeic } from './recipePhotoHeic.js';
import { uploadPolicy } from './uploadPolicy.js';

const MAX_PIXELS = 40_000_000;
const MAX_SIDE = 1600;

const photoFormats = new Map([
  ['image/jpeg', 'jpeg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/heic', 'heif'],
  ['image/heif', 'heif'],
]);

export async function normalizeRecipePhoto(
  bytes: Uint8Array,
  contentType: string,
) {
  if (!bytes.byteLength) throw badRequest('Choose a non-empty photo.');
  if (bytes.byteLength > uploadPolicy.maxFileBytes) {
    throw tooLarge(
      `Choose a photo no larger than ${uploadPolicy.maxFileBytes / 1024 / 1024} MiB.`,
    );
  }

  const format = photoFormats.get(contentType);
  if (!format) throw badRequest('Choose a JPEG, PNG, WebP, or HEIC photo.');

  try {
    const source = sharp(bytes, {
      limitInputPixels: MAX_PIXELS,
      failOn: 'warning',
      sequentialRead: true,
    });
    const metadata = await source.metadata();
    if (
      metadata.format !== format ||
      (format === 'heif' && metadata.compression !== 'hevc')
    ) {
      throw badRequest('The photo contents do not match its file type.');
    }
    if (metadata.width * metadata.height > MAX_PIXELS) {
      throw tooLarge('Choose a photo no larger than 40 megapixels.');
    }

    let image = source.autoOrient();
    if (format === 'heif') {
      const { pixels, width, height } = await decodeHeic(bytes, MAX_PIXELS);
      image = sharp(pixels, {
        raw: { width, height, channels: 4 },
        limitInputPixels: MAX_PIXELS,
      });
    }
    const { data, info } = await image
      .resize({
        width: MAX_SIDE,
        height: MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 85 })
      .timeout({ seconds: 15 })
      .toBuffer({ resolveWithObject: true });
    return {
      bytes: data,
      contentType: 'image/webp' as const,
      width: info.width,
      height: info.height,
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (
      error instanceof Error &&
      error.message.includes('Input image exceeds pixel limit')
    ) {
      throw tooLarge('Choose a photo no larger than 40 megapixels.');
    }
    throw badRequest(
      'This photo could not be read. Choose an uncorrupted JPEG, PNG, WebP, or HEIC photo.',
    );
  }
}
