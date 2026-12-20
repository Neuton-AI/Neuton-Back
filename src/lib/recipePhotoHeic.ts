import { createRequire } from 'node:module';
import { tooLarge } from './errors.js';

type HeifContext = { readonly kind: 'HeifContext' };
type HeifHandle = { readonly kind: 'HeifHandle' };
type HeifImage = { readonly kind: 'HeifImage' };
type HeifEnum = { readonly value: number };

interface HeifDecoder {
  heif_context_alloc(): HeifContext;
  heif_context_free(context: HeifContext): void;
  heif_context_set_maximum_image_size_limit(context: HeifContext, maxWidth: number): void;
  heif_context_read_from_memory(context: HeifContext, bytes: Uint8Array): { code: HeifEnum };
  heif_context_get_primary_image_handle(context: HeifContext): HeifHandle | null;
  heif_image_handle_get_width(handle: HeifHandle): number;
  heif_image_handle_get_height(handle: HeifHandle): number;
  heif_image_handle_release(handle: HeifHandle): void;
  heif_image_release(image: HeifImage): void;
  heif_colorspace: { heif_colorspace_RGB: HeifEnum };
  heif_chroma: { heif_chroma_interleaved_RGBA: HeifEnum };
  heif_js_decode_image2(handle: HeifHandle, colorspace: HeifEnum, chroma: HeifEnum): {
    image?: HeifImage;
    channels?: { width: number; height: number; stride: number; data: Uint8Array }[];
  };
}

const load = createRequire(import.meta.url);

export function decodeHeic(bytes: Uint8Array, maxPixels: number) {
  const decoder = load('libheif-js/wasm-bundle') as HeifDecoder;
  const context = decoder.heif_context_alloc();
  try {
    decoder.heif_context_set_maximum_image_size_limit(context, Math.ceil(Math.sqrt(maxPixels)));
    if (decoder.heif_context_read_from_memory(context, bytes).code.value !== 0) {
      throw new Error('Unable to read HEIC container');
    }
    const handle = decoder.heif_context_get_primary_image_handle(context);
    if (!handle) throw new Error('HEIC is missing its primary image');

    try {
      const width = decoder.heif_image_handle_get_width(handle);
      const height = decoder.heif_image_handle_get_height(handle);
      if (width <= 0 || height <= 0) throw new Error('Invalid HEIC image dimensions');
      if (width * height > maxPixels) throw tooLarge('Choose a photo no larger than 40 megapixels.');

      const decoded = decoder.heif_js_decode_image2(
        handle, decoder.heif_colorspace.heif_colorspace_RGB, decoder.heif_chroma.heif_chroma_interleaved_RGBA,
      );
      if (!decoded.image) throw new Error('Unable to decode HEIC image');
      try {
        const plane = decoded.channels?.[0];
        const rowBytes = width * 4;
        if (!plane || plane.width !== width || plane.height !== height ||
            plane.stride < rowBytes || plane.data.length < plane.stride * height) {
          throw new Error('Unexpected HEIC pixel layout');
        }

        const pixels = new Uint8Array(rowBytes * height);
        for (let row = 0; row < height; row++) {
          const offset = row * plane.stride;
          pixels.set(plane.data.subarray(offset, offset + rowBytes), row * rowBytes);
        }
        return { pixels, width, height };
      } finally {
        decoder.heif_image_release(decoded.image);
      }
    } finally {
      decoder.heif_image_handle_release(handle);
    }
  } finally {
    decoder.heif_context_free(context);
  }
}
