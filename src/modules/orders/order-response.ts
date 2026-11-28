import { hasShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import { ownerOrderFinancialFields, type PublicOrderResponse } from './contracts.js';

const protectedFields = new Set<string>(ownerOrderFinancialFields);

function omitFinancialFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitFinancialFields);
  if (typeof value !== 'object' || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;

  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !protectedFields.has(key))
    .map(([key, field]) => [key, omitFinancialFields(field)]));
}

/** Used only on order output envelopes, including historical JSON. */
export function projectOrderResponse<T>(actor: ActorContext, body: T): PublicOrderResponse<T> {
  const response = hasShopPermission(actor.role, 'orders.view_profit') ? body : omitFinancialFields(body);
  return response as PublicOrderResponse<T>;
}
