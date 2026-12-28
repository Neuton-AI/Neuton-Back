import { domainHarness } from './domainApp.js';

export { SHOP_ID, TEST_SHOP, USER_ID } from './domainApp.js';

export function buildReceiptsApp() {
  return domainHarness('owner');
}
