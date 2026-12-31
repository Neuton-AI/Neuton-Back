import { env } from '../../env.js';
import { observeDependencyCall } from '../../telemetry/dependency.js';
import type { ReceiptExtraction } from '../gemini.js';
import { apiLogger } from '../logger/index.js';
import {
  createScrapySearch,
  type ProductSearch,
  ScrapyApiError,
} from './scrapy-api.js';

export type { ScrapyProduct as PriceResult } from './scrapy-api.js';

export function searchProductForCountry(country: string): ProductSearch {
  const remoteSearch = createScrapySearch({
    baseUrl: env.SCRAPY_API_BASE_URL,
    apiKey: env.SCRAPY_API_KEY,
    country,
    timeoutMs: env.SCRAPY_API_TIMEOUT_MS,
  });

  return async (query, queryType = 'name', alternativeQuery) => {
    try {
      return await remoteSearch(query, queryType, alternativeQuery);
    } catch (error) {
      apiLogger.warn(
        {
          event: 'supermarket_search_failed',
          queryType,
          ...(error instanceof ScrapyApiError
            ? {
                reason: error.reason,
                upstreamStatus: error.upstreamStatus,
                upstreamCode: error.upstreamCode,
                retryAfterSeconds: error.retryAfterSeconds,
                upstreamRequestId: error.requestId,
              }
            : { reason: 'invalid_query' }),
        },
        'Supermarket search failed',
      );
      throw error;
    }
  };
}

export async function getValidSkuEnrichment(
  sku: string,
  search: ProductSearch,
) {
  return (await search(sku, 'sku')).filter((item) => item.itemCode === sku);
}

export async function getValidNameEnrichment(
  name: string,
  search: ProductSearch,
) {
  return (await search(name, 'name')).filter(
    (item) => item.itemName?.toLowerCase() === name.toLowerCase(),
  );
}

export async function getScoredEnrichment(
  rawName: string,
  rawMaterialName: string,
  search: ProductSearch,
) {
  const primary = rawName.trim();
  const material = rawMaterialName.trim();
  const query = primary || material;
  if (!query) return [];
  const alternative =
    primary && material && material !== primary ? material : undefined;
  const results = await search(query, 'name', alternative);
  return results.slice(0, 5);
}

export async function enrichReciptItems(
  extraction: ReceiptExtraction,
  search: ProductSearch,
) {
  const availableSearch: ProductSearch = async (query, type, alternative) => {
    try {
      return await search(query, type, alternative);
    } catch {
      return [];
    }
  };
  return Promise.all(
    extraction.items.map(async (item) =>
      observeDependencyCall(
        {
          dependency: 'product_enrichment',
          provider: 'scrapy',
          operation: 'catalog.lookup',
          attempt: 1,
          technology: 'http',
        },
        async (recordMetadata) => {
          let itemEnrichment = item.rawSku
            ? await getValidSkuEnrichment(item.rawSku, availableSearch)
            : [];
          item.isSkuEnriched = itemEnrichment.length > 0;
          if (!item.isSkuEnriched)
            itemEnrichment = await getValidNameEnrichment(
              item.rawName,
              availableSearch,
            );
          if (!itemEnrichment.length) {
            itemEnrichment = await getScoredEnrichment(
              item.rawName,
              item.rawMaterialName,
              availableSearch,
            );
          }
          if (itemEnrichment.length)
            recordMetadata({ outcome: 'success', reason: 'none' });
          else recordMetadata({ outcome: 'degraded', reason: 'none' });
          return { item, itemEnrichment };
        },
      ),
    ),
  );
}
