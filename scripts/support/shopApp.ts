import type { ShopRole } from '../../src/modules/identity/contracts.js';
import { domainHarness } from './domainApp.js';

export function buildShopApp(role: ShopRole = 'owner') {
  return domainHarness(role);
}
