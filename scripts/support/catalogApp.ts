import {domainHarness} from './domainApp.js';
import type { searchProductForCountry } from '../../src/lib/supermarket/product-search.js';
export {SHOP_ID,USER_ID,TEST_SHOP} from './domainApp.js';
export const NOW=new Date('2026-06-15T12:34:56Z');
export function buildCatalogApp(role='owner', search?: typeof searchProductForCountry, countryCode?: string | null) {
  return domainHarness(role, search, countryCode);
}
