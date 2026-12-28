import { hasShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import {
  orderPaymentFields,
  ownerOrderFinancialFields,
  type PublicOrderResponse,
} from './contracts.js';

function omitFields(value: unknown, fields: ReadonlySet<string>): unknown {
  if (Array.isArray(value))
    return value.map((field) => omitFields(field, fields));
  if (typeof value !== 'object' || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !fields.has(key))
      .map(([key, field]) => [key, omitFields(field, fields)]),
  );
}

export function projectOrderResponse<T>(
  actor: ActorContext,
  body: T,
): PublicOrderResponse<T>;
export function projectOrderResponse(
  actor: ActorContext,
  body: unknown,
): unknown {
  const fields = new Set<string>();
  if (!hasShopPermission(actor.role, 'orders.view_profit')) {
    ownerOrderFinancialFields.forEach((field) => {
      fields.add(field);
    });
  }
  if (!hasShopPermission(actor.role, 'payments.view')) {
    orderPaymentFields.forEach((field) => {
      fields.add(field);
    });
  }
  return fields.size ? omitFields(body, fields) : body;
}
