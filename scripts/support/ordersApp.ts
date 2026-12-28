import type { ShopRole } from '../../src/modules/identity/contracts.js';
import { domainHarness } from './domainApp.js';

export { SHOP_ID, TEST_SHOP, USER_ID } from './domainApp.js';

export function buildOrdersApp(role: ShopRole = 'owner') {
  return domainHarness(role);
}
