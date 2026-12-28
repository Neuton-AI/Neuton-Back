import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import {
  INGREDIENT_CONVERSION_SOURCES,
  INGREDIENT_CONVERSION_STATUSES,
  INGREDIENT_CONVERSION_UNITS,
  INVENTORY_UNITS,
  RECIPE_CONVERSION_MODES,
  RECIPE_PHOTO_STATUSES,
  RECIPE_STATUSES,
} from './enums.js';
import { shops, users } from './identity.js';

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex('categories_shop_id_name_unique').on(t.shopId, t.name)],
).enableRLS();

export const inventoryItems = pgTable(
  'inventory_items',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').references(() => categories.id, {
      onDelete: 'set null',
    }),
    name: text('name').notNull(),
    rawMaterialName: text('raw_material_name').notNull(),
    sku: text('sku'),
    imageUrl: text('image_url'),
    unit: text('unit', { enum: INVENTORY_UNITS }).notNull(),
    baseUnit: text('base_unit').notNull(),
    baseUnitAmount: numeric('base_unit_amount', {
      precision: 24,
      scale: 3,
    }).notNull(),
    baseUnitCost: numeric('base_unit_cost', {
      precision: 18,
      scale: 6,
    }).notNull(),
    baseUnitAverageCost: numeric('base_unit_average_cost', {
      precision: 18,
      scale: 6,
    })
      .notNull()
      .default('0'),
    currentQuantity: numeric('current_quantity', { precision: 12, scale: 3 })
      .notNull()
      .default('0'),
    reorderLevel: numeric('reorder_level', { precision: 12, scale: 3 }),
    lastUnitCost: numeric('last_unit_cost', { precision: 12, scale: 4 }),
    averageUnitCost: numeric('average_unit_cost', { precision: 12, scale: 4 }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('inventory_items_shop_id_name_unique').on(t.shopId, t.name),
    index('inventory_items_shop_id_sku_idx')
      .on(t.shopId, t.sku)
      .where(sql`${t.sku} IS NOT NULL`),
  ],
).enableRLS();

export const recipes = pgTable(
  'recipes',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').references(() => categories.id, {
      onDelete: 'set null',
    }),
    name: text('name').notNull(),
    description: text('description'),
    imageUrl: text('image_url'),
    previewPhotoId: uuid('preview_photo_id'),
    prepTimeMinutes: integer('prep_time_minutes').notNull().default(0),
    yieldQuantity: numeric('yield_quantity', { precision: 12, scale: 3 })
      .notNull()
      .default('1'),
    yieldUnit: text('yield_unit').notNull().default('portion'),
    targetMarginPct: numeric('target_margin_pct', { precision: 5, scale: 2 }),
    allergens: text('allergens').array(),
    steps: jsonb('steps')
      .$type<{ stepNumber: number; instruction: string }[]>()
      .notNull()
      .default([]),
    isActive: boolean('is_active').notNull().default(true),
    status: text('status', { enum: RECIPE_STATUSES })
      .notNull()
      .default('pending'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('recipes_shop_id_name_unique').on(t.shopId, t.name),
    index('recipes_shop_id_idx').on(t.shopId),
    index('recipes_shop_id_status_idx').on(t.shopId, t.status),
  ],
).enableRLS();

export const generalPrices = pgTable(
  'general_prices',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    rawName: text('raw_name').notNull(),
    sku: text('sku'),
    countryCode: varchar('country_code', { length: 2 }),
    manualShopId: uuid('manual_shop_id').references(() => shops.id, {
      onDelete: 'cascade',
    }),
    rawMaterialName: text('raw_material_name').notNull(),
    rawSrcUnit: text('raw_src_unit'),
    srcUnit: text('src_unit'),
    baseUnit: text('base_unit'),
    baseUnitAmount: numeric('base_unit_amount', { precision: 24, scale: 3 }),
    baseUnitCost: numeric('base_unit_cost', { precision: 18, scale: 6 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('general_prices_manual_shop_idx')
      .on(t.manualShopId)
      .where(sql`${t.manualShopId} IS NOT NULL`),
    check(
      'general_prices_scope_check',
      sql`
    (${t.manualShopId} IS NULL AND ${t.countryCode} IS NOT NULL AND ${t.sku} IS NOT NULL)
    OR (${t.manualShopId} IS NOT NULL AND ${t.countryCode} IS NULL AND ${t.sku} IS NULL)
  `,
    ),
    uniqueIndex('general_prices_country_material_sku_unique').on(
      t.countryCode,
      t.rawMaterialName,
      t.sku,
    ),
    check(
      'general_prices_country_code_canonical',
      sql`${t.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    index('general_prices_sku_idx').on(t.sku),
  ],
);

export const ingredientConversions = pgTable(
  'ingredient_conversions',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    countryCode: varchar('country_code', { length: 2 }).notNull(),
    canonicalIngredient: text('canonical_ingredient').notNull(),
    preparation: text('preparation').notNull(),
    fromUnit: text('from_unit', {
      enum: INGREDIENT_CONVERSION_UNITS,
    }).notNull(),
    toUnit: text('to_unit', { enum: INGREDIENT_CONVERSION_UNITS }).notNull(),
    measurementConvention: text('measurement_convention').notNull(),
    factor: numeric('factor', { precision: 24, scale: 12 }).notNull(),
    source: text('source', { enum: INGREDIENT_CONVERSION_SOURCES }).notNull(),
    modelVersion: text('model_version'),
    status: text('status', { enum: INGREDIENT_CONVERSION_STATUSES })
      .notNull()
      .default('active'),
    confirmationCount: integer('confirmation_count').notNull().default(0),
    discrepancyCount: integer('discrepancy_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('ingredient_conversions_active_key_unique')
      .on(
        t.countryCode,
        t.canonicalIngredient,
        t.preparation,
        t.fromUnit,
        t.toUnit,
        t.measurementConvention,
      )
      .where(sql`${t.status} = 'active'`),
    check(
      'ingredient_conversions_country_code_canonical',
      sql`${t.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'ingredient_conversions_identity_non_empty',
      sql`length(btrim(${t.canonicalIngredient})) > 0 AND length(btrim(${t.preparation})) > 0 AND length(btrim(${t.measurementConvention})) > 0 AND length(btrim(${t.source})) > 0`,
    ),
    check(
      'ingredient_conversions_units_check',
      sql`${t.fromUnit} IN ('g', 'ml', 'each') AND ${t.toUnit} IN ('g', 'ml', 'each') AND ${t.fromUnit} <> ${t.toUnit}`,
    ),
    check(
      'ingredient_conversions_factor_positive',
      sql`${t.factor} > 0 AND ${t.factor} <> 'NaN'::numeric AND ${t.factor} <> 'Infinity'::numeric`,
    ),
    check(
      'ingredient_conversions_status_check',
      sql`${t.status} IN ('active', 'invalidated')`,
    ),
    check(
      'ingredient_conversions_counts_non_negative',
      sql`${t.confirmationCount} >= 0 AND ${t.discrepancyCount} >= 0`,
    ),
  ],
);

export const ingredientConversionDiscrepancies = pgTable(
  'ingredient_conversion_discrepancies',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    factorId: uuid('factor_id')
      .notNull()
      .references(() => ingredientConversions.id, { onDelete: 'cascade' }),
    cachedFactor: numeric('cached_factor', {
      precision: 24,
      scale: 12,
    }).notNull(),
    freshFactor: numeric('fresh_factor', {
      precision: 24,
      scale: 12,
    }).notNull(),
    fromUnit: text('from_unit', {
      enum: INGREDIENT_CONVERSION_UNITS,
    }).notNull(),
    toUnit: text('to_unit', { enum: INGREDIENT_CONVERSION_UNITS }).notNull(),
    differencePct: numeric('difference_pct', {
      precision: 18,
      scale: 4,
    }).notNull(),
    tolerancePct: numeric('tolerance_pct', {
      precision: 10,
      scale: 4,
    }).notNull(),
    freshModelVersion: text('fresh_model_version'),
    observedAt: timestamp('observed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('ingredient_conversion_discrepancies_factor_id_idx').on(t.factorId),
    check(
      'ingredient_conversion_discrepancies_factors_positive',
      sql`${t.cachedFactor} > 0 AND ${t.cachedFactor} <> 'NaN'::numeric AND ${t.cachedFactor} <> 'Infinity'::numeric AND ${t.freshFactor} > 0 AND ${t.freshFactor} <> 'NaN'::numeric AND ${t.freshFactor} <> 'Infinity'::numeric`,
    ),
    check(
      'ingredient_conversion_discrepancies_units_check',
      sql`${t.fromUnit} IN ('g', 'ml', 'each') AND ${t.toUnit} IN ('g', 'ml', 'each') AND ${t.fromUnit} <> ${t.toUnit}`,
    ),
    check(
      'ingredient_conversion_discrepancies_percentages_valid',
      sql`${t.differencePct} >= 0 AND ${t.differencePct} <> 'NaN'::numeric AND ${t.differencePct} <> 'Infinity'::numeric AND ${t.tolerancePct} > 0 AND ${t.tolerancePct} <> 'NaN'::numeric AND ${t.tolerancePct} <> 'Infinity'::numeric`,
    ),
  ],
);

export const recipeIngredients = pgTable(
  'recipe_ingredients',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    recipeId: uuid('recipe_id')
      .notNull()
      .references(() => recipes.id, { onDelete: 'cascade' }),
    inventoryItemId: uuid('inventory_item_id').references(
      () => inventoryItems.id,
      {
        onDelete: 'restrict',
      },
    ),
    generalPriceId: uuid('general_price_id').references(
      () => generalPrices.id,
      {
        onDelete: 'set null',
      },
    ),
    extractedName: text('extracted_name').notNull(),
    rawMaterialName: text('raw_material_name').notNull(),
    quantity: numeric('quantity', { precision: 12, scale: 3 }).notNull(),
    rawSrcUnit: text('raw_src_unit').notNull(),
    baseUnit: text('base_unit'),
    baseUnitAmount: numeric('base_unit_amount', { precision: 24, scale: 3 }),
    conversionFactorId: uuid('conversion_factor_id').references(
      () => ingredientConversions.id,
      {
        onDelete: 'set null',
      },
    ),
    conversionSource: text('conversion_source', {
      enum: INGREDIENT_CONVERSION_SOURCES,
    }),
    conversionMode: text('conversion_mode', { enum: RECIPE_CONVERSION_MODES }),
    appliedConversionFactor: numeric('applied_conversion_factor', {
      precision: 24,
      scale: 12,
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('recipe_ingredients_recipe_id_idx').on(t.recipeId),
    index('recipe_ingredients_shop_id_idx').on(t.shopId),
    check(
      'recipe_ingredients_price_link_check',
      sql`num_nonnulls(${t.inventoryItemId}, ${t.generalPriceId}) <= 1`,
    ),
    check(
      'recipe_ingredients_conversion_mode_check',
      sql`${t.conversionMode} IS NULL OR ${t.conversionMode} IN ('fresh_estimate', 'cache_hit')`,
    ),
    check(
      'recipe_ingredients_applied_conversion_factor_positive',
      sql`${t.appliedConversionFactor} IS NULL OR (${t.appliedConversionFactor} > 0 AND ${t.appliedConversionFactor} <> 'NaN'::numeric AND ${t.appliedConversionFactor} <> 'Infinity'::numeric)`,
    ),
  ],
).enableRLS();

export const recipePhotos = pgTable(
  'recipe_photos',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    shopId: uuid('shop_id')
      .notNull()
      .references(() => shops.id, { onDelete: 'cascade' }),
    recipeId: uuid('recipe_id')
      .notNull()
      .references(() => recipes.id, { onDelete: 'cascade' }),
    uploadedBy: uuid('uploaded_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    status: text('status', { enum: RECIPE_PHOTO_STATUSES })
      .notNull()
      .default('uploading'),
    rawStoragePath: text('raw_storage_path'),
    rawContentType: text('raw_content_type').notNull(),
    rawByteSize: integer('raw_byte_size').notNull(),
    originalFilename: text('original_filename'),
    storagePath: text('storage_path'),
    contentType: text('content_type'),
    byteSize: integer('byte_size'),
    width: integer('width'),
    height: integer('height'),
    position: integer('position'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    committedAt: timestamp('committed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('recipe_photos_shop_recipe_idx').on(t.shopId, t.recipeId),
    uniqueIndex('recipe_photos_committed_position_unique')
      .on(t.recipeId, t.position)
      .where(sql`${t.status} = 'committed'`),
    index('recipe_photos_expires_at_idx')
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    check(
      'recipe_photos_status_check',
      sql`${t.status} IN ('uploading', 'ready', 'committed')`,
    ),
    check(
      'recipe_photos_state_check',
      sql`(${t.status} = 'uploading' AND ${t.rawStoragePath} IS NOT NULL AND ${t.position} IS NULL AND ${t.expiresAt} IS NOT NULL)
      OR (${t.status} = 'ready' AND ${t.storagePath} IS NOT NULL AND ${t.position} IS NULL AND ${t.expiresAt} IS NOT NULL)
      OR (${t.status} = 'committed' AND ${t.storagePath} IS NOT NULL AND ${t.position} BETWEEN 0 AND 4 AND ${t.expiresAt} IS NULL)`,
    ),
    check(
      'recipe_photos_raw_byte_size_check',
      sql`${t.rawByteSize} > 0 AND ${t.rawByteSize} <= 10485760`,
    ),
    check(
      'recipe_photos_tenant_path_check',
      sql`(${t.rawStoragePath} IS NULL OR left(${t.rawStoragePath}, 37) = ${t.shopId}::text || '/')
      AND (${t.storagePath} IS NULL OR left(${t.storagePath}, 37) = ${t.shopId}::text || '/')`,
    ),
  ],
).enableRLS();

export type Category = typeof categories.$inferSelect;
export type InventoryItem = typeof inventoryItems.$inferSelect;
export type NewInventoryItem = typeof inventoryItems.$inferInsert;
export type GeneralPrice = typeof generalPrices.$inferSelect;
export type NewGeneralPrice = typeof generalPrices.$inferInsert;
export type IngredientConversion = typeof ingredientConversions.$inferSelect;
export type NewIngredientConversion = typeof ingredientConversions.$inferInsert;
export type IngredientConversionDiscrepancy =
  typeof ingredientConversionDiscrepancies.$inferSelect;
export type NewIngredientConversionDiscrepancy =
  typeof ingredientConversionDiscrepancies.$inferInsert;
export type Recipe = typeof recipes.$inferSelect;
export type NewRecipe = typeof recipes.$inferInsert;
export type RecipePhoto = typeof recipePhotos.$inferSelect;
export type NewRecipePhoto = typeof recipePhotos.$inferInsert;
export type RecipeIngredient = typeof recipeIngredients.$inferSelect;
export type NewRecipeIngredient = typeof recipeIngredients.$inferInsert;
