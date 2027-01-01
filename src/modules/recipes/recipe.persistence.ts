import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import type { Recipe } from '../../db/schema/catalog.js';
import {
  generalPrices,
  inventoryItems,
  mediaUploads,
  recipeIngredients,
  recipes,
  shops,
} from '../../db/schema/index.js';
import type { ReadDatabase, TransactionalDatabase } from '../../db/types.js';
import {
  assertCatalogLinks,
  priceAvailableToShop,
} from '../../lib/catalogLinks.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { prepareManualProduct } from '../../lib/manualProduct.js';
import { quantity } from '../../lib/money.js';
import type { prepareBarcodePrice } from '../../lib/recipeBarcodePrice.js';
import { recipeIngredientUnitCost } from '../../lib/recipeCostQuery.js';
import {
  resolveEditedIngredients,
  type SavedRecipeIngredientConversion,
} from '../../lib/recipeEdits.js';
import { escapeLikePattern } from '../../lib/recipeName.js';
import { saveScrapyPrice } from '../../lib/recipePriceFallback.js';
import { assertRecipeCapacity } from '../billing/quota.persistence.js';
import type {
  CreateRecipeInput,
  PreparedRecipeIngredient,
  RecipeDto,
  RecipeGalleryPatchInput,
  RecipePatchInput,
  RecipePhotoDto,
  RecipeQuery,
  RecipeSourceDto,
  VerifyRecipeInput,
} from './contracts.js';
import {
  applyRecipeGalleryChange,
  readCommittedRecipePhotos,
  resolvePreviewPhotoId,
} from './recipe-photos.persistence.js';
export const RECIPE_DATABASE = Symbol('RECIPE_DATABASE');

function ingredientValues(
  shopId: string,
  recipeId: string,
  ingredients: readonly (Omit<PreparedRecipeIngredient, 'baseUnitAmount'> & {
    baseUnitAmount?: number | string | null;
  })[],
) {
  return ingredients.map((ingredient) => {
    const row: typeof recipeIngredients.$inferInsert = {
      shopId,
      recipeId,
      inventoryItemId: ingredient.inventoryItemId ?? null,
      generalPriceId: ingredient.generalPriceId ?? null,
      extractedName: ingredient.extractedName,
      rawMaterialName: ingredient.rawMaterialName,
      quantity: quantity(ingredient.quantity),
      rawSrcUnit: ingredient.rawSrcUnit,
      baseUnit: ingredient.baseUnit ?? null,
      baseUnitAmount:
        typeof ingredient.baseUnitAmount === 'string'
          ? ingredient.baseUnitAmount
          : (ingredient.baseUnitAmount?.toFixed(3) ?? null),
    };
    if (ingredient.conversionFactorId != null) {
      row.conversionFactorId = ingredient.conversionFactorId;
    }
    if (ingredient.conversionSource != null) {
      row.conversionSource = ingredient.conversionSource;
    }
    if (ingredient.conversionMode != null) {
      row.conversionMode = ingredient.conversionMode;
    }
    if (ingredient.appliedConversionFactor != null) {
      row.appliedConversionFactor = ingredient.appliedConversionFactor;
    }
    return row;
  });
}

async function readLockedRecipeIngredients(
  tx: ReadDatabase,
  shopId: string,
  recipeId: string,
): Promise<SavedRecipeIngredientConversion[]> {
  return tx
    .select({
      inventoryItemId: recipeIngredients.inventoryItemId,
      generalPriceId: recipeIngredients.generalPriceId,
      extractedName: recipeIngredients.extractedName,
      rawMaterialName: recipeIngredients.rawMaterialName,
      quantity: recipeIngredients.quantity,
      rawSrcUnit: recipeIngredients.rawSrcUnit,
      baseUnit: recipeIngredients.baseUnit,
      baseUnitAmount: recipeIngredients.baseUnitAmount,
      conversionFactorId: recipeIngredients.conversionFactorId,
      conversionSource: recipeIngredients.conversionSource,
      conversionMode: recipeIngredients.conversionMode,
      appliedConversionFactor: recipeIngredients.appliedConversionFactor,
    })
    .from(recipeIngredients)
    .where(
      and(
        eq(recipeIngredients.recipeId, recipeId),
        eq(recipeIngredients.shopId, shopId),
      ),
    )
    .orderBy(asc(recipeIngredients.id))
    .for('update');
}

function mapRecipe(recipe: Recipe, photos: RecipePhotoDto[] = []): RecipeDto {
  return {
    id: recipe.id,
    shopId: recipe.shopId,
    categoryId: recipe.categoryId,
    name: recipe.name,
    description: recipe.description,
    imageUrl: recipe.imageUrl,
    previewPhotoId: resolvePreviewPhotoId(photos, recipe.previewPhotoId),
    photos,
    prepTimeMinutes: recipe.prepTimeMinutes,
    yieldQuantity: recipe.yieldQuantity,
    yieldUnit: recipe.yieldUnit,
    targetMarginPct: recipe.targetMarginPct,
    allergens: recipe.allergens?.slice() ?? null,
    steps: recipe.steps.map((step) => ({
      stepNumber: step.stepNumber,
      instruction: step.instruction,
    })),
    isActive: recipe.isActive,
    status: recipe.status,
    errorMessage: recipe.errorMessage,
    createdAt: recipe.createdAt.toISOString(),
    updatedAt: recipe.updatedAt.toISOString(),
  };
}
@Injectable()
export class RecipePersistence {
  readonly database: TransactionalDatabase;

  constructor(@Inject(RECIPE_DATABASE) database: TransactionalDatabase = db) {
    this.database = database;
  }

  async createRecipe(
    shopId: string,
    input: CreateRecipeInput,
  ): Promise<RecipeDto> {
    return this.database.transaction(async (tx) => {
      await assertCatalogLinks(tx, shopId, input);
      await assertRecipeCapacity(tx, shopId);
      const [recipe] = await tx
        .insert(recipes)
        .values({
          shopId,
          name: input.name,
          description: input.description ?? null,
          imageUrl: input.imageUrl ?? null,
          categoryId: input.categoryId ?? null,
          prepTimeMinutes: input.prepTimeMinutes,
          yieldQuantity: quantity(input.yieldQuantity),
          yieldUnit: input.yieldUnit,
          targetMarginPct: input.targetMarginPct?.toFixed(2) ?? null,
          allergens: input.allergens,
          steps: input.steps ?? [],
          status: 'pending',
        })
        .returning();
      if (!recipe) throw new Error('Recipe insert returned no row');
      await tx
        .insert(recipeIngredients)
        .values(ingredientValues(shopId, recipe.id, input.ingredients));
      return mapRecipe(recipe);
    });
  }

  async editRecipe(
    shopId: string,
    id: string,
    input: Omit<RecipePatchInput, 'ingredients' | 'gallery'>,
    ingredients?: readonly PreparedRecipeIngredient[],
    gallery?: RecipeGalleryPatchInput,
    traceId = 'recipe-edit',
  ): Promise<RecipeDto> {
    const patch: Partial<typeof recipes.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.name !== undefined) patch.name = input.name;
    if (input.description !== undefined)
      patch.description = input.description ?? null;
    if (input.imageUrl !== undefined) patch.imageUrl = input.imageUrl ?? null;
    if (input.categoryId !== undefined)
      patch.categoryId = input.categoryId ?? null;
    if (input.prepTimeMinutes !== undefined)
      patch.prepTimeMinutes = input.prepTimeMinutes;
    if (input.yieldQuantity !== undefined)
      patch.yieldQuantity = quantity(input.yieldQuantity);
    if (input.yieldUnit !== undefined) patch.yieldUnit = input.yieldUnit;
    if (input.targetMarginPct !== undefined) {
      patch.targetMarginPct =
        input.targetMarginPct === null
          ? null
          : input.targetMarginPct.toFixed(2);
    }
    if (input.allergens !== undefined) patch.allergens = input.allergens;
    if (input.steps !== undefined) patch.steps = input.steps ?? [];

    const result = await this.database.transaction(async (tx) => {
      const existing = await tx
        .select({ id: recipes.id, previewPhotoId: recipes.previewPhotoId })
        .from(recipes)
        .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
        .for('update')
        .limit(1);
      if (!existing[0]) throw notFound('Recipe not found');

      const linkUnits = await assertCatalogLinks(tx, shopId, {
        categoryId: input.categoryId,
        ingredients,
      });

      let photos: RecipePhotoDto[];
      if (gallery !== undefined) {
        const applied = await applyRecipeGalleryChange(tx, {
          shopId,
          recipeId: id,
          currentPreviewPhotoId: existing[0].previewPhotoId,
          gallery,
          traceId,
        });
        patch.previewPhotoId = applied.previewPhotoId;
        photos = applied.photos;
      } else {
        const photosByRecipe = await readCommittedRecipePhotos(tx, shopId, [
          id,
        ]);
        photos = photosByRecipe.get(id) ?? [];
      }

      const rows = await tx
        .update(recipes)
        .set(patch)
        .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
        .returning();
      if (!rows[0]) throw notFound('Recipe not found');

      if (ingredients !== undefined) {
        const savedIngredients = await readLockedRecipeIngredients(
          tx,
          shopId,
          id,
        );
        const resolvedIngredients = resolveEditedIngredients(
          ingredients,
          savedIngredients,
          linkUnits,
        );
        await tx
          .delete(recipeIngredients)
          .where(
            and(
              eq(recipeIngredients.recipeId, id),
              eq(recipeIngredients.shopId, shopId),
            ),
          );
        if (resolvedIngredients.length) {
          await tx
            .insert(recipeIngredients)
            .values(ingredientValues(shopId, id, resolvedIngredients));
        }
      }

      return { recipe: rows[0], photos };
    });

    return mapRecipe(result.recipe, result.photos);
  }

  async verifyRecipe(
    shopId: string,
    id: string,
    input: VerifyRecipeInput,
  ): Promise<RecipeDto> {
    const recipe = await this.database.transaction(async (tx) => {
      const rows = await tx
        .select({
          status: recipes.status,
          hasUpload: sql<boolean>`EXISTS (
            SELECT 1 FROM ${mediaUploads}
            WHERE ${mediaUploads.recipeId} = ${recipes.id}
              AND ${mediaUploads.shopId} = ${recipes.shopId}
              AND ${mediaUploads.kind} = 'recipe'
          )`,
        })
        .from(recipes)
        .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
        .for('update')
        .limit(1);
      const existing = rows[0];
      if (!existing) throw notFound('Recipe not found');
      if (existing.status === 'verified')
        throw conflict('Recipe is already verified');
      if (existing.hasUpload && existing.status !== 'unverified') {
        throw conflict('Recipe must finish extraction before verification');
      }
      const linkUnits = await assertCatalogLinks(tx, shopId, input);

      const patch: Partial<typeof recipes.$inferInsert> = {
        status: 'verified',
        errorMessage: null,
        updatedAt: new Date(),
      };

      const updated = await tx
        .update(recipes)
        .set(patch)
        .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
        .returning();
      if (!updated[0]) throw notFound('Recipe not found');

      if (input.ingredients) {
        const savedIngredients = await readLockedRecipeIngredients(
          tx,
          shopId,
          id,
        );
        const resolvedIngredients = resolveEditedIngredients(
          input.ingredients,
          savedIngredients,
          linkUnits,
        );
        await tx
          .delete(recipeIngredients)
          .where(
            and(
              eq(recipeIngredients.recipeId, id),
              eq(recipeIngredients.shopId, shopId),
            ),
          );
        if (resolvedIngredients.length) {
          await tx
            .insert(recipeIngredients)
            .values(ingredientValues(shopId, id, resolvedIngredients));
        }
      }

      const photosByRecipe = await readCommittedRecipePhotos(tx, shopId, [id]);
      return { recipe: updated[0], photos: photosByRecipe.get(id) ?? [] };
    });

    return mapRecipe(recipe.recipe, recipe.photos);
  }

  async listRecipes(shopId: string, query: RecipeQuery): Promise<RecipeDto[]> {
    const conditions = [eq(recipes.shopId, shopId)];
    if (!query.includeInactive) conditions.push(eq(recipes.isActive, true));
    if (!query.includeUnverified)
      conditions.push(eq(recipes.status, 'verified'));
    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`;
      conditions.push(sql`${recipes.name} ILIKE ${pattern} ESCAPE '\\'`);
    }
    const rows = await this.database
      .select()
      .from(recipes)
      .where(and(...conditions))
      .orderBy(asc(recipes.name));
    const photosByRecipe = await readCommittedRecipePhotos(
      this.database,
      shopId,
      rows.map((row) => row.id),
    );
    return rows.map((row) => mapRecipe(row, photosByRecipe.get(row.id) ?? []));
  }

  async archiveRecipe(shopId: string, id: string): Promise<boolean> {
    const scope = and(eq(recipes.id, id), eq(recipes.shopId, shopId));
    const [updated] = await this.database
      .update(recipes)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(scope, eq(recipes.isActive, true)))
      .returning({ id: recipes.id });
    if (updated) return true;

    const [archived] = await this.database
      .update(recipes)
      .set({ updatedAt: new Date() })
      .where(and(scope, eq(recipes.isActive, false)))
      .returning({ id: recipes.id });
    if (!archived) throw notFound('Recipe not found');
    return false;
  }

  async recipe(shopId: string, id: string): Promise<RecipeDto> {
    const [recipe] = await this.database
      .select()
      .from(recipes)
      .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
      .limit(1);
    if (!recipe) throw notFound('Recipe not found');
    const photosByRecipe = await readCommittedRecipePhotos(
      this.database,
      shopId,
      [id],
    );
    return mapRecipe(recipe, photosByRecipe.get(id) ?? []);
  }

  async recipeSources(shopId: string, id: string): Promise<RecipeSourceDto[]> {
    const [upload] = await this.database
      .select({ sources: mediaUploads.sources })
      .from(mediaUploads)
      .where(
        and(
          eq(mediaUploads.recipeId, id),
          eq(mediaUploads.shopId, shopId),
          eq(mediaUploads.kind, 'recipe'),
        ),
      )
      .limit(1);
    return (upload?.sources ?? []).map((source) => ({
      sourceId: source.sourceId,
      storagePath: source.storagePath,
      contentType: source.contentType,
      originalFilename: source.originalFilename,
      byteSize: source.byteSize,
      ...(source.preview ? { preview: source.preview } : {}),
    }));
  }

  async assertRecipe(shopId: string, id: string) {
    const [recipe] = await this.database
      .select({ id: recipes.id })
      .from(recipes)
      .where(and(eq(recipes.id, id), eq(recipes.shopId, shopId)))
      .limit(1);
    if (!recipe) throw notFound('Recipe not found');
  }
  async manualProduct(
    shopId: string,
    product: ReturnType<typeof prepareManualProduct>,
  ) {
    const [saved] = await this.database
      .insert(generalPrices)
      .values({ ...product, manualShopId: shopId })
      .returning({ id: generalPrices.id });
    if (!saved) throw new Error('Manual general price insert returned no row');
    return { ...product, id: saved.id, name: product.rawName };
  }
  async barcodePrice(
    countryCode: string,
    price: Awaited<ReturnType<typeof prepareBarcodePrice>>['price'],
  ) {
    return saveScrapyPrice(this.database, countryCode, price);
  }
}

export async function readRecipeCostIngredients(
  shopId: string,
  recipeId: string,
  database: ReadDatabase = db,
) {
  return database
    .select({
      id: recipeIngredients.id,
      inventoryItemId: recipeIngredients.inventoryItemId,
      generalPriceId: recipeIngredients.generalPriceId,
      extractedName: recipeIngredients.extractedName,
      rawSrcUnit: recipeIngredients.rawSrcUnit,
      rawMaterialName: recipeIngredients.rawMaterialName,
      baseUnit: recipeIngredients.baseUnit,
      baseUnitAmount: recipeIngredients.baseUnitAmount,
      quantity: recipeIngredients.quantity,
      retrievedName: sql<
        string | null
      >`coalesce(${inventoryItems.name}, ${generalPrices.rawName})`,
      currentQuantity: inventoryItems.currentQuantity,
      inventoryUnit: inventoryItems.unit,
      inventoryBaseUnit: inventoryItems.baseUnit,
      inventoryBaseUnitAmount: inventoryItems.baseUnitAmount,
      averageUnitCost: recipeIngredientUnitCost,
    })
    .from(recipeIngredients)
    .innerJoin(shops, eq(shops.id, recipeIngredients.shopId))
    .leftJoin(
      inventoryItems,
      and(
        eq(inventoryItems.id, recipeIngredients.inventoryItemId),
        eq(inventoryItems.shopId, shopId),
      ),
    )
    .leftJoin(
      generalPrices,
      and(
        eq(generalPrices.id, recipeIngredients.generalPriceId),
        priceAvailableToShop(),
      ),
    )
    .where(
      and(
        eq(recipeIngredients.shopId, shopId),
        eq(recipeIngredients.recipeId, recipeId),
      ),
    )
    .orderBy(asc(recipeIngredients.id));
}
