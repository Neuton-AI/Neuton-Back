import type { searchProductForCountry } from '../../src/lib/supermarket/product-search.js';
import type { ShopRole } from '../../src/modules/identity/contracts.js';
import { domainHarness } from './domainApp.js';

export { SHOP_ID, TEST_SHOP, USER_ID } from './domainApp.js';

export function buildCatalogApp(
  role: ShopRole = 'owner',
  search?: typeof searchProductForCountry,
  countryCode?: string,
) {
  return domainHarness(role, search, countryCode);
}
