import { badRequest } from './errors.js';

const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'heif',
  'heim',
  'heis',
  'hevm',
  'hevs',
]);

function asciiSlice(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.byteLength < start + length) return '';
  let text = '';
  for (let index = 0; index < length; index += 1) {
    const code = bytes[start + index];
    if (code === undefined) return '';
    text += String.fromCharCode(code);
  }
  return text;
}

function matchesPdf(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

function matchesJpeg(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function matchesPng(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function matchesWebp(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    asciiSlice(bytes, 0, 4) === 'RIFF' &&
    asciiSlice(bytes, 8, 4) === 'WEBP'
  );
}

function matchesHeif(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12 || asciiSlice(bytes, 4, 4) !== 'ftyp') {
    return false;
  }
  const majorBrand = asciiSlice(bytes, 8, 4);
  if (HEIF_BRANDS.has(majorBrand)) return true;

  const declaredBoxSize =
    ((bytes[0] ?? 0) << 24) |
    ((bytes[1] ?? 0) << 16) |
    ((bytes[2] ?? 0) << 8) |
    (bytes[3] ?? 0);
  const boxEnd = Math.min(
    bytes.byteLength,
    declaredBoxSize >= 16 ? declaredBoxSize : bytes.byteLength,
    64,
  );
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (HEIF_BRANDS.has(asciiSlice(bytes, offset, 4))) {
      return true;
    }
  }
  return false;
}

export function hasValidDocumentMagicBytes(
  bytes: Uint8Array,
  contentType: string,
): boolean {
  switch (contentType) {
    case 'application/pdf':
      return matchesPdf(bytes);
    case 'image/jpeg':
      return matchesJpeg(bytes);
    case 'image/png':
      return matchesPng(bytes);
    case 'image/webp':
      return matchesWebp(bytes);
    case 'image/heic':
    case 'image/heif':
      return matchesHeif(bytes);
    default:
      return false;
  }
}

export function assertDocumentMagicBytes(
  bytes: Uint8Array,
  contentType: string,
): void {
  if (!hasValidDocumentMagicBytes(bytes, contentType)) {
    throw badRequest(
      'Uploaded file contents do not match its declared media type',
    );
  }
}
