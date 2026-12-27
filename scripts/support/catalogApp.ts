import type { searchProductForCountry } from '../../src/lib/supermarket/product-search.js';
import { domainHarness } from './domainApp.js';

export { SHOP_ID, TEST_SHOP, USER_ID } from './domainApp.js';
export const NOW = new Date('2026-06-15T12:34:56Z');
export function buildCatalogApp(
  role = 'owner',
  search?: typeof searchProductForCountry,
  countryCode?: string,
) {
  return domainHarness(role, search, countryCode);
}
