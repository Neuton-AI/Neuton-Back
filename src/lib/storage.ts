import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../env.js';
import {
  type DependencyResultMetadata,
  observeDependencyCall,
} from '../telemetry/dependency.js';
import { badRequest } from './errors.js';

const ALLOWED_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
] as const;

export type AllowedContentType = (typeof ALLOWED_CONTENT_TYPES)[number];

const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
};

export const RECIPE_PHOTO_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;

export type RecipePhotoContentType =
  (typeof RECIPE_PHOTO_CONTENT_TYPES)[number];

const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

export function assertContentType(contentType: string): AllowedContentType {
  const allowed = ALLOWED_CONTENT_TYPES.find((type) => type === contentType);
  if (allowed === undefined) {
    throw badRequest(`Unsupported content type: ${contentType}`);
  }
  return allowed;
}

export function buildStoragePath(input: {
  shopId: string;
  kind: 'receipts' | 'recipes';
  contentType: string;
  extension?: string;
}): string {
  const ext =
    input.extension ??
    EXTENSION_BY_TYPE[input.contentType] ??
    input.contentType.split('/')[1] ??
    'bin';
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${input.shopId}/${input.kind}/${unique}.${ext}`;
}

export function buildRecipePhotoStagingPath(input: {
  shopId: string;
  recipeId: string;
  photoId: string;
  contentType: RecipePhotoContentType;
}): string {
  const ext = EXTENSION_BY_TYPE[input.contentType] ?? 'bin';
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${input.shopId}/recipe-photos/${input.recipeId}/${input.photoId}/raw-${unique}.${ext}`;
}

export function buildRecipePhotoRenditionPath(input: {
  shopId: string;
  recipeId: string;
  photoId: string;
}): string {
  return `${input.shopId}/recipe-photos/${input.recipeId}/${input.photoId}/photo.webp`;
}

function classifyStorageError(error: unknown): DependencyResultMetadata | null {
  const status =
    error instanceof S3ServiceException
      ? error.$metadata.httpStatusCode
      : undefined;
  const name = error instanceof Error ? error.name : undefined;
  if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') {
    return {
      outcome: 'failure',
      reason: 'resource_not_found',
      retryable: false,
    };
  }
  if (status === 401 || status === 403) {
    return {
      outcome: 'rejected',
      reason: 'credentials_rejected',
      retryable: false,
    };
  }
  if (status === 429 || name === 'SlowDown') {
    return { outcome: 'rejected', reason: 'rate_limited', retryable: true };
  }
  if (status === 408 || status === 504) {
    return { outcome: 'failure', reason: 'timeout', retryable: true };
  }
  if (status !== undefined && status >= 500) {
    return {
      outcome: 'failure',
      reason: 'dependency_unavailable',
      retryable: true,
    };
  }
  return null;
}

function observeStorage<T>(
  operation:
    | 'document.sign'
    | 'document.upload'
    | 'document.download'
    | 'document.inspect'
    | 'document.delete',
  run: (setMetadata: (meta: DependencyResultMetadata) => void) => Promise<T>,
): Promise<T> {
  return observeDependencyCall(
    {
      dependency: 'object_storage',
      provider: 'cloudflare_r2',
      operation,
      attempt: 1,
      technology: 's3',
    },
    async (setMetadata) => {
      try {
        return await run(setMetadata);
      } catch (error) {
        const mapped = classifyStorageError(error);
        if (mapped) setMetadata(mapped);
        throw error;
      }
    },
  );
}

export async function createPresignedUploadUrl(
  key: string,
  contentType: string,
) {
  return observeStorage('document.sign', () =>
    getSignedUrl(
      r2,
      new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: key,
        ContentType: contentType,
      }),
      { expiresIn: env.UPLOAD_URL_TTL_SECONDS },
    ),
  );
}

export interface PresignedDownloadOptions {
  contentType?: string;
  disposition?: 'inline' | 'attachment';
  filename?: string | null;
}

function sanitizeDownloadFilename(filename: string | null | undefined): string {
  const trimmed = filename?.trim() ?? '';
  let cleaned = '';
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    const char = trimmed.charAt(index);
    if (char === '"' || char === '\\' || code === 10 || code === 13) {
      continue;
    }
    cleaned += code >= 32 && code <= 126 ? char : '_';
  }
  const safe = cleaned.trim().slice(0, 120);
  return safe.length > 0 ? safe : 'document';
}

export async function createPresignedDownloadUrl(
  key: string,
  options?: PresignedDownloadOptions,
) {
  const responseContentDisposition =
    options?.disposition === 'attachment'
      ? `attachment; filename="${sanitizeDownloadFilename(options.filename)}"`
      : undefined;
  return observeStorage('document.sign', () =>
    getSignedUrl(
      r2,
      new GetObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: key,
        ...(options?.contentType
          ? { ResponseContentType: options.contentType }
          : {}),
        ...(responseContentDisposition
          ? { ResponseContentDisposition: responseContentDisposition }
          : {}),
      }),
      {
        expiresIn: 3600,
      },
    ),
  );
}

export async function putPreviewBytes(
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  await observeStorage('document.upload', async () => {
    await r2.send(
      new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: key,
        Body: bytes,
        ContentType: 'image/webp',
        CacheControl: 'private, max-age=3600',
      }),
      { abortSignal: AbortSignal.timeout(15_000) },
    );
  });
}

export async function deleteObject(
  key: string,
  signal?: AbortSignal,
): Promise<void> {
  await observeStorage('document.delete', async () => {
    await r2.send(
      new DeleteObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }),
      { abortSignal: signal },
    );
  });
}

export async function getObjectBytes(
  key: string,
  maxBytes = env.MAX_UPLOAD_BYTES,
): Promise<Uint8Array> {
  return observeStorage('document.download', async (setMetadata) => {
    const result = await r2.send(
      new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }),
    );
    if (!result.Body) {
      setMetadata({
        outcome: 'failure',
        reason: 'resource_not_found',
        retryable: false,
      });
      throw new Error('Storage response has no body');
    }
    const bytes = await result.Body.transformToByteArray();
    if (bytes.byteLength > maxBytes) {
      setMetadata({
        outcome: 'rejected',
        reason: 'invalid_input',
        retryable: false,
      });
      throw new Error('Storage object exceeds upload byte limit');
    }
    return bytes;
  });
}

export async function getObjectMetadata(key: string) {
  return observeStorage('document.inspect', async () => {
    const result = await r2.send(
      new HeadObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }),
    );
    return {
      byteSize: result.ContentLength ?? 0,
      contentType: result.ContentType ?? '',
    };
  });
}
