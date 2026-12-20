import type { SourcePreview } from '../../db/schema/uploads.js';
import type { IngredientConversionSource, RecipeConversionMode } from '../../db/schema/enums.js';
import type { OrderPricingResult } from '../../lib/pricing.js';
import { z } from 'zod';
import { htmlFree } from '../../lib/safeText.js';
import {
  recipeGalleryPatchSchema,
  type RecipeGalleryPatchInput,
  type RecipePhotoDto,
} from './recipe-photos.contracts.js';

export type { RecipeGalleryPatchInput, RecipePhotoDto };

const queryBoolean = z
  .union([
    z.boolean(),
    z.enum(['true', 'false']).transform((value) => value === 'true'),
  ])
  .default(false);
export const recipeQuerySchema = z
  .object({
    search: z.string().trim().max(120).optional(),
    includeInactive: queryBoolean,
    includeUnverified: queryBoolean,
  })
  .strict();
export const recipeIdSchema = z.object({ id: z.string().uuid() });
export type RecipeQuery = z.infer<typeof recipeQuerySchema>;

/** Costing only depends on these recipe values, not on a database row. */
export interface RecipeCostingInput {
  id: string;
  prepTimeMinutes: number;
  yieldQuantity: string;
  targetMarginPct: string | null;
}

export interface RecipeDto extends RecipeCostingInput {
  shopId: string;
  categoryId: string | null;
  name: string;
  description: string | null;
  imageUrl: string | null;
  previewPhotoId: string | null;
  photos: RecipePhotoDto[];
  yieldUnit: string;
  allergens: string[] | null;
  steps: { stepNumber: number; instruction: string }[];
  isActive: boolean;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecipeSourceDto {
  preview?: SourcePreview;
  sourceId: string;
  storagePath: string;
  contentType: string;
  originalFilename: string | null;
  byteSize: number;
}

export interface CostedRecipeDto extends RecipeDto, OrderPricingResult {
  costing: RecipeCostingDto;
}

export interface RecipeDetailDto extends CostedRecipeDto {
  sources: RecipeSourceDto[];
}

export interface RecipeIngredientCostDto {
  id: string;
  retrievedName: string;
  quantity: number;
  rawSrcUnit: string;
  rawMaterialName: string;
  baseUnit: string | null;
  baseUnitAmount: string | null;
  averageUnitCost: number | null;
  lineCost: number | null;
  currentQuantity: number;
  inventoryItemId: string | null;
  generalPriceId: string | null;
  extractedName: string;
  linked: boolean;
}

export interface RecipeCostingDto {
  costComplete: boolean;
  unresolvedCount: number;
  unitCost: number | null;
  ingredientsCost: number;
  laborCost: number;
  batchCost: number | null;
  retailPrice: number | null;
  /** Preserve the existing incomplete-result representation. */
  appliedMarginPercent: number | '0.00';
  yieldQuantity: number;
  inStock: boolean;
  linkedCount: number;
  totalCount: number;
  ingredients: RecipeIngredientCostDto[];
}

export const recipeIngredientSchema = z
  .object({
    inventoryItemId: z.string().uuid().nullable().optional(),
    generalPriceId: z.string().uuid().nullable().optional(),
    extractedName: htmlFree(z.string().trim().min(1).max(160)),
    rawMaterialName: htmlFree(z.string().trim().min(1).max(160)),
    quantity: z.coerce.number().positive(),
    rawSrcUnit: htmlFree(z.string().trim().min(1).max(24)),
    baseUnit: z.enum(['g', 'ml', 'each']).nullable().optional(),
    baseUnitAmount: z
      .number()
      .finite()
      .positive()
      .max(999999999999.999)
      .nullable()
      .optional(),
  })
  .refine(
    (ingredient) => !(ingredient.inventoryItemId && ingredient.generalPriceId),
    'Choose one ingredient price source',
  );

export const recipeSchema = z.object({
  name: htmlFree(z.string().trim().min(1).max(160)),
  description: htmlFree(z.string().trim().max(2_000)).nullable().optional(),
  imageUrl: z.string().trim().url().max(500).nullable().optional(),
  categoryId: z.string().uuid().nullable().optional(),
  prepTimeMinutes: z.coerce.number().int().min(0).max(10_000).default(0),
  yieldQuantity: z.coerce.number().positive().max(100_000).default(1),
  yieldUnit: htmlFree(z.string().trim().min(1).max(24)).default('portion'),
  targetMarginPct: z.coerce.number().min(0).max(999).nullable().optional(),
  allergens: z
    .array(htmlFree(z.string().trim().min(1).max(40)))
    .max(20)
    .default([]),
  steps: z
    .array(
      z.object({
        stepNumber: z.number().int().positive(),
        instruction: htmlFree(z.string().trim().min(1).max(20_000)),
      }),
    )
    .max(500)
    .refine(
      (steps) => steps.every((step, index) => step.stepNumber === index + 1),
      'Steps must be numbered in order',
    )
    .optional(),
  ingredients: z.array(recipeIngredientSchema).min(1),
});

export const recipePatchSchema = recipeSchema.partial().extend({
  gallery: recipeGalleryPatchSchema.optional(),
});

export type CreateRecipeInput = z.infer<typeof recipeSchema>;
export type RecipePatchInput = z.infer<typeof recipePatchSchema>;
export type RecipeIngredientInput = z.infer<typeof recipeIngredientSchema>;
export type PreparedRecipeIngredient = Omit<
  RecipeIngredientInput,
  'baseUnit'
> & {
  baseUnit?: string | null;
  conversionFactorId?: string | null;
  conversionSource?: IngredientConversionSource | null;
  conversionMode?: RecipeConversionMode | null;
  appliedConversionFactor?: string | null;
};
export const verifyRecipeSchema = z.object({
  ingredients: z.array(recipeIngredientSchema).min(1).optional(),
});
export type VerifyRecipeInput = z.infer<typeof verifyRecipeSchema>;
export const barcodePriceSchema = z.object({
  barcode: z
    .string()
    .trim()
    .regex(/^\d{4,64}$/),
  rawMaterialName: htmlFree(z.string().trim().min(1).max(160)),
  quantity: z.number().finite().positive().max(999999999.999),
  rawSrcUnit: htmlFree(z.string().trim().min(1).max(24)),
});
export type BarcodePriceInput = z.infer<typeof barcodePriceSchema>;
export interface BarcodePriceDto {
  id: string;
  rawName: string;
  sku: string | null;
  rawMaterialName: string;
  rawSrcUnit: string | null;
  srcUnit: string | null;
  baseUnit: string | null;
  baseUnitAmount: string;
  baseUnitCost: string;
  quantity: number;
}
