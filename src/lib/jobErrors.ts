export class ExtractionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Gemini extraction timed out after ${timeoutMs}ms`);
    this.name = 'ExtractionTimeoutError';
  }
}

export const PROCESSING_FAILURE_MESSAGE =
  'Processing failed. Submit the document to try again.';

export function httpStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const status = 'status' in error ? error.status : undefined;
  if (typeof status === 'number' && status >= 400 && status < 600)
    return status;

  const message =
    error instanceof Error
      ? error.message
      : 'message' in error && typeof error.message === 'string'
        ? error.message
        : '';
  const match = message.match(/"code"\s*:\s*(\d{3})/);
  if (match) return Number(match[1]);
  return null;
}

export function isUnknownModelError(error: unknown): boolean {
  const status = httpStatus(error);
  if (status !== 400 && status !== 404) return false;

  const message = error instanceof Error ? error.message : String(error);
  return /not found|not supported|unknown model|invalid model/i.test(message);
}

export function isPermanentError(error: unknown): boolean {
  if (isUnknownModelError(error)) return false;
  const status = httpStatus(error);
  if (status === null) return false;
  return (
    status === 400 ||
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 413 ||
    status === 422
  );
}

export function publicFailureMessage(error: unknown): string {
  const status = httpStatus(error);
  let raw: string | undefined;
  if (error instanceof Error) raw = error.message;
  if (typeof error === 'string') raw = error;

  if (status === 402) {
    return 'The AI vision service has no prepaid credit left. Add credit in AI Studio, then upload the receipt again.';
  }
  if (status === 401 || status === 403) {
    return 'The AI vision service rejected its credentials. Check GEMINI_API_KEY.';
  }
  if (status === 429) {
    return 'The AI vision service is rate limiting requests. Retry in a minute.';
  }
  if (status === 413) {
    return 'The uploaded document is too large for the vision service.';
  }
  if (status !== null && status >= 500) {
    return 'The AI vision service is busy right now and every model was out of capacity. Upload the document again in a few minutes.';
  }
  if (
    error instanceof ExtractionTimeoutError ||
    raw?.includes('deadline exceeded')
  ) {
    return 'Processing timed out. Submit the document to try again.';
  }
  if (raw?.includes('NoSuchKey'))
    return 'The uploaded document is no longer in storage.';
  if (raw?.includes('exceeds MAX_UPLOAD_BYTES'))
    return 'The uploaded document is larger than the configured limit.';

  return PROCESSING_FAILURE_MESSAGE;
}
