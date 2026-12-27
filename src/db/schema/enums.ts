export const SHOP_ROLES = ['owner', 'admin', 'member'] as const;
export type ShopRole = (typeof SHOP_ROLES)[number];

export const RECEIPT_STATUSES = [
  'pending',
  'processing',
  'unverified',
  'verified',
  'failed',
] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export const RECIPE_STATUSES = [
  'pending',
  'processing',
  'unverified',
  'verified',
  'failed',
] as const;
export type RecipeStatus = (typeof RECIPE_STATUSES)[number];

export const ORDER_STATUSES = ['processing', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const INVENTORY_UNITS = ['kg', 'g', 'l', 'ml', 'unit', 'pack'] as const;
export type InventoryUnit = (typeof INVENTORY_UNITS)[number];

export const INGREDIENT_CONVERSION_UNITS = ['g', 'ml', 'each'] as const;
export type IngredientConversionUnit =
  (typeof INGREDIENT_CONVERSION_UNITS)[number];

export const INGREDIENT_CONVERSION_SOURCES = ['gemini'] as const;
export type IngredientConversionSource =
  (typeof INGREDIENT_CONVERSION_SOURCES)[number];

export const INGREDIENT_CONVERSION_STATUSES = [
  'active',
  'invalidated',
] as const;
export type IngredientConversionStatus =
  (typeof INGREDIENT_CONVERSION_STATUSES)[number];

export const RECIPE_CONVERSION_MODES = ['fresh_estimate', 'cache_hit'] as const;
export type RecipeConversionMode = (typeof RECIPE_CONVERSION_MODES)[number];

export const MEDIA_KINDS = ['receipt', 'recipe'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const RECIPE_PHOTO_STATUSES = [
  'uploading',
  'ready',
  'committed',
] as const;
export type RecipePhotoStatus = (typeof RECIPE_PHOTO_STATUSES)[number];

export const PRICE_CHAINS = ['shufersal', 'carrefour'] as const;
export type PriceChain = (typeof PRICE_CHAINS)[number];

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
