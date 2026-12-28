import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import sharp from 'sharp';
import { decodeHeic } from '../src/lib/recipePhotoHeic.js';
import { normalizeRecipePhoto } from '../src/lib/recipePhotoImage.js';
import { uploadPolicy } from '../src/lib/uploadPolicy.js';

test('normalizes JPEG, PNG, and WebP to bounded WebP', async () => {
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const input = await sharp({
      create: { width: 3200, height: 2400, channels: 3, background: 'red' },
    })
      .toFormat(format)
      .toBuffer();
    const result = await normalizeRecipePhoto(input, `image/${format}`);
    const metadata = await sharp(result.bytes).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(result.contentType, 'image/webp');
    assert.deepEqual([result.width, result.height], [1600, 1200]);
  }
});

test('applies JPEG orientation and removes metadata', async () => {
  const input = await sharp({
    create: { width: 40, height: 30, channels: 3, background: 'red' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const result = await normalizeRecipePhoto(input, 'image/jpeg');
  assert.deepEqual([result.width, result.height], [30, 40]);
  assert.equal((await sharp(result.bytes).metadata()).orientation, undefined);
});

test('rejects empty, oversized, unsupported, mislabeled and truncated data', async () => {
  const png = await sharp({
    create: { width: 40, height: 30, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer();
  await assert.rejects(normalizeRecipePhoto(Buffer.alloc(0), 'image/png'), {
    statusCode: 400,
  });
  await assert.rejects(
    normalizeRecipePhoto(
      Buffer.alloc(uploadPolicy.maxFileBytes + 1),
      'image/png',
    ),
    { statusCode: 413 },
  );
  await assert.rejects(normalizeRecipePhoto(png, 'application/pdf'), {
    statusCode: 400,
  });
  await assert.rejects(normalizeRecipePhoto(png, 'image/jpeg'), {
    statusCode: 400,
  });
  await assert.rejects(normalizeRecipePhoto(png.subarray(0, 40), 'image/png'), {
    statusCode: 400,
  });
  await assert.rejects(normalizeRecipePhoto(png, 'image/heic'), {
    statusCode: 400,
  });
});

test('rejects a compressed image whose decoded area exceeds 40 megapixels', async () => {
  const png = await sharp({
    create: { width: 8000, height: 5100, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  assert.ok(png.byteLength < uploadPolicy.maxFileBytes);
  await assert.rejects(normalizeRecipePhoto(png, 'image/png'), {
    statusCode: 413,
  });
});

test('decodes an iPhone 15 Pro HEIC with a container rotation', {
  skip:
    !process.env.RECIPE_PHOTO_IPHONE_HEIC &&
    'Set RECIPE_PHOTO_IPHONE_HEIC to the PhotoPrism iPhone 15 Pro fixture',
}, async () => {
  const fixture = process.env.RECIPE_PHOTO_IPHONE_HEIC;
  assert.ok(fixture);
  const input = await readFile(fixture);
  const result = await normalizeRecipePhoto(input, 'image/heic');
  assert.deepEqual([result.width, result.height], [1200, 1600]);
  assert.equal((await sharp(result.bytes).metadata()).format, 'webp');
  await assert.rejects(
    normalizeRecipePhoto(input.subarray(0, 512), 'image/heic'),
    { statusCode: 400 },
  );
  await assert.rejects(() => decodeHeic(input, 1_000_000), { statusCode: 413 });
});
