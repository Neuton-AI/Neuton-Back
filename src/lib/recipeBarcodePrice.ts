import { badRequest, notFound } from './errors.js';
import {
  normalizePriceName,
  selectFallbackProduct,
} from './recipePriceFallback.js';
import { getValidSkuEnrichment } from './supermarket/product-search.js';
import { normalizeProductPrice } from './supermarket/productConversion.js';
import type { ProductSearch } from './supermarket/scrapy-api.js';

type BarcodePriceInput = {
  barcode: string;
  rawMaterialName: string;
  quantity: number;
  rawSrcUnit: string;
};

export async function prepareBarcodePrice(
  input: BarcodePriceInput,
  search: ProductSearch,
) {
  let matches = await getValidSkuEnrichment(input.barcode, search);
  if (matches.length === 0 && /^0\d{13}$/.test(input.barcode)) {
    matches = await getValidSkuEnrichment(input.barcode.slice(1), search);
  }
  const product = selectFallbackProduct(matches);
  if (!product) throw notFound('No supermarket product found for this barcode');
  const price = normalizeProductPrice(
    product,
    normalizePriceName(product.itemName ?? ''),
  );
  if (!price)
    throw badRequest('This product has no usable package measurement or price');

  return { price, quantity: Number(product.quantity) };
}
