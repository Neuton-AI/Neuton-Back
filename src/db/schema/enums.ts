export const SHOP_ROLES = ['owner', 'admin', 'member'] as const;
export type ShopRole = (typeof SHOP_ROLES)[number];

/**
 * The receipt lifecycle as the *user* sees it:
 *
 * `pending` → `processing` → `unverified` → `verified`
 *
 * `unverified` is where the worker stops: the document has been read and the
 * lines saved, but nobody has approved them and inventory has not moved.
 * `verified` is only ever written by `POST /receipts/:id/verify`, and that same
 * word is what analytics counts as spend, so `unverified` receipts are
 * deliberately absent from revenue and expense totals.
 */
export const RECEIPT_STATUSES = [
  'pending',
  'processing',
  'unverified',
  'verified',
  'failed',
] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

/**
 * The recipe lifecycle mirrors receipts: pending while queued, processing while
 * the vision worker extracts, unverified until a human approves, verified once
 * accepted. Financial impact is live-read (costing), so status gates visibility
 * only, not costing math.
 */
export const RECIPE_STATUSES = ['pending', 'processing', 'unverified', 'verified', 'failed'] as const;
export type RecipeStatus = (typeof RECIPE_STATUSES)[number];

/**
 * The order lifecycle as the shop sees it:
 *
 * `processing` → `delivered`, with `cancelled` reachable from either
 *
 * Every order starts as `processing`. A person verifies it via
 * `POST /orders/:id/verify` to move it to `delivered`.
 *
 * A cancellation that retains the order sets its status to `cancelled` via
 * `POST /orders/:id/cancel`. The invoice number stays assigned, and analytics
 * excludes the void from sales.
 */
export const ORDER_STATUSES = ['processing', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const INVENTORY_UNITS = ['kg', 'g', 'l', 'ml', 'unit', 'pack'] as const;
export type InventoryUnit = (typeof INVENTORY_UNITS)[number];

export const INGREDIENT_CONVERSION_UNITS = ['g', 'ml', 'each'] as const;
export type IngredientConversionUnit = (typeof INGREDIENT_CONVERSION_UNITS)[number];

export const INGREDIENT_CONVERSION_SOURCES = ['gemini'] as const;
export type IngredientConversionSource = (typeof INGREDIENT_CONVERSION_SOURCES)[number];

export const INGREDIENT_CONVERSION_STATUSES = ['active', 'invalidated'] as const;
export type IngredientConversionStatus = (typeof INGREDIENT_CONVERSION_STATUSES)[number];

export const RECIPE_CONVERSION_MODES = ['fresh_estimate', 'cache_hit'] as const;
export type RecipeConversionMode = (typeof RECIPE_CONVERSION_MODES)[number];

export const MEDIA_KINDS = ['receipt', 'recipe'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const RECIPE_PHOTO_STATUSES = ['uploading', 'ready', 'committed'] as const;
export type RecipePhotoStatus = (typeof RECIPE_PHOTO_STATUSES)[number];

/**
 * The Israeli supermarket chains whose public PriceFull feeds populate
 * `general_prices`. Text-typed on purpose (no CHECK constraint), mirroring the
 * other status columns: the worker is the only writer and this list is what
 * keeps the values honest.
 */
export const PRICE_CHAINS = ['shufersal', 'carrefour'] as const;
export type PriceChain = (typeof PRICE_CHAINS)[number];

/** Slugs that must never be handed out to a shop because they collide with app routes. */
export const RESERVED_SLUGS = [
  'admin',
  'app',
  'api',
  'login',
  'settings',
  'dashboard',
  'profile',
  'catalog',
  'orders',
  'capture',
  'auth',
] as const;
