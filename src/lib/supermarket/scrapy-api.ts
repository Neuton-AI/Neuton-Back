import { z } from 'zod';
import {
  type DependencyOutcome,
  type DependencyReason,
  observeDependencyCall,
} from '../../telemetry/dependency.js';
import { AppError } from '../errors.js';

const productSchema = z.looseObject({
  countryCode: z.string(),
  chainId: z.string().min(1),
  itemCode: z.string().min(1),
  itemName: z.string().nullable(),
  manufactureName: z.string().nullable(),
  itemPrice: z.string().nullable(),
  quantity: z.string().nullable(),
  unitQty: z.string().nullable(),
  score: z.number(),
});

export type ScrapyProduct = z.infer<typeof productSchema>;
type QueryType = 'name' | 'sku';
export type ProductSearch = (
  query: string,
  queryType?: QueryType,
  alternativeQuery?: string,
) => Promise<ScrapyProduct[]>;

const errorCodeSchema = z.object({
  error: z.object({
    code: z.enum([
      'UNSUPPORTED_COUNTRY',
      'VALIDATION_ERROR',
      'UNAUTHORIZED',
      'INVALID_API_KEY',
      'API_KEY_REVOKED',
      'API_KEY_EXPIRED',
      'RATE_LIMITED',
      'UNAVAILABLE',
    ]),
  }),
});

export class ScrapyApiError extends AppError {
  readonly reason: 'http' | 'timeout' | 'network' | 'response';
  readonly upstreamStatus: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly requestId: string | undefined;
  readonly upstreamCode: string | undefined;

  constructor(
    reason: 'http' | 'timeout' | 'network' | 'response',
    upstreamStatus?: number,
    retryAfterSeconds?: number,
    requestId?: string,
    upstreamCode?: string,
  ) {
    super(
      503,
      'SUPERMARKET_UNAVAILABLE',
      'Supermarket search is temporarily unavailable',
    );
    this.name = 'ScrapyApiError';
    this.reason = reason;
    this.upstreamStatus = upstreamStatus;
    this.retryAfterSeconds = retryAfterSeconds;
    this.requestId = requestId;
    this.upstreamCode = upstreamCode;
  }
}

function retryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : undefined;
}

function searchParams(
  q: string,
  queryType: QueryType,
  country: string,
  alternativeQuery?: string,
) {
  const params = new URLSearchParams({ q, queryType, country });
  const alternate = alternativeQuery?.trim();
  if (queryType !== 'name' || !alternate || alternate === q) return params;
  if (alternate.length > 200) {
    throw new AppError(
      400,
      'BAD_REQUEST',
      'Alternative search query exceeds 200 characters',
    );
  }
  params.set('alternativeQuery', alternate);
  return params;
}

export function createScrapySearch(options: {
  baseUrl: string;
  apiKey: string;
  country: string;
  timeoutMs?: number;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}): ProductSearch {
  const endpoint = new URL('/v1/search', options.baseUrl);
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error('Scrapy-API base URL must be HTTP(S) without credentials');
  }
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new Error('Scrapy-API key is required');
  if (options.country.length !== 2 || !/^[A-Za-z]{2}$/.test(options.country)) {
    throw new Error('Invalid Scrapy-API country');
  }
  const country = options.country.toUpperCase();
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error('Invalid Scrapy-API timeout');
  return async (query, queryType = 'name', alternativeQuery) => {
    const q = query.trim();
    if (!q) return [];
    if (q.length > 200)
      throw new AppError(
        400,
        'BAD_REQUEST',
        'Search query exceeds 200 characters',
      );
    const url = new URL(endpoint);
    url.search = searchParams(
      q,
      queryType,
      country,
      alternativeQuery,
    ).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    return observeDependencyCall(
      {
        dependency: 'product_enrichment',
        provider: 'scrapy',
        operation: 'catalog.lookup',
        attempt: 1,
        technology: 'http',
      },
      async (recordMetadata) => {
        let response: Response | undefined;
        try {
          response = await (options.fetch ?? globalThis.fetch)(url, {
            signal: controller.signal,
            headers: {
              accept: 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            redirect: 'error',
          });
          const requestId = response.headers.get('x-request-id') ?? undefined;
          if (!response.ok) {
            const parsed = errorCodeSchema.safeParse(
              await response.json().catch(() => undefined),
            );
            throw new ScrapyApiError(
              'http',
              response.status,
              retryAfter(response.headers.get('retry-after')),
              requestId,
              parsed.success ? parsed.data.error.code : undefined,
            );
          }
          const body: unknown = await response.json();
          const parsed = z.array(productSchema).safeParse(body);
          if (
            !parsed.success ||
            parsed.data.some((row) => row.countryCode !== country)
          ) {
            throw new ScrapyApiError(
              'response',
              response.status,
              undefined,
              requestId,
            );
          }
          recordMetadata({ outcome: 'success', reason: 'none' });
          return parsed.data;
        } catch (error) {
          if (error instanceof ScrapyApiError) {
            recordMetadata(mapScrapyApiError(error));
            throw error;
          }
          if (controller.signal.aborted) {
            recordMetadata({ outcome: 'failure', reason: 'timeout' });
            throw new ScrapyApiError('timeout');
          }
          if (error instanceof SyntaxError) {
            recordMetadata({ outcome: 'failure', reason: 'invalid_response' });
            throw new ScrapyApiError(
              'response',
              response?.status,
              undefined,
              response?.headers.get('x-request-id') ?? undefined,
            );
          }
          recordMetadata({
            outcome: 'failure',
            reason: 'dependency_unavailable',
          });
          throw new ScrapyApiError('network');
        } finally {
          clearTimeout(timer);
          await response?.body?.cancel().catch(() => undefined);
        }
      },
    );
  };
}

function mapScrapyApiError(error: ScrapyApiError): {
  outcome: DependencyOutcome;
  reason: DependencyReason;
} {
  switch (error.reason) {
    case 'timeout':
      return { outcome: 'failure', reason: 'timeout' };
    case 'response':
      return { outcome: 'failure', reason: 'invalid_response' };
    case 'network':
      return { outcome: 'failure', reason: 'dependency_unavailable' };
    case 'http':
      if (error.upstreamStatus === 401 || error.upstreamStatus === 403)
        return { outcome: 'rejected', reason: 'credentials_rejected' };
      if (error.upstreamStatus === 402)
        return { outcome: 'rejected', reason: 'credit_exhausted' };
      if (error.upstreamStatus === 429)
        return { outcome: 'rejected', reason: 'rate_limited' };
      if (error.upstreamStatus === 400)
        return { outcome: 'rejected', reason: 'invalid_input' };
      if (error.upstreamStatus !== undefined && error.upstreamStatus >= 500)
        return { outcome: 'failure', reason: 'dependency_unavailable' };
      return { outcome: 'failure', reason: 'unknown' };
  }
}
