import { Inject, Injectable, Optional } from '@nestjs/common';
import type { z } from 'zod';
import type { DatabaseTransaction } from '../../db/types.js';
import { DomainAudit } from '../../lib/domainAudit.js';
import {
  type manualProductSchema,
  prepareManualProduct,
} from '../../lib/manualProduct.js';
import { prepareBarcodePrice } from '../../lib/recipeBarcodePrice.js';
import { convertEditedIngredients } from '../../lib/recipeEdits.js';
import { searchProductForCountry } from '../../lib/supermarket/product-search.js';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type { CommitEffect } from '../sync/sync.service.js';
import type {
  BarcodePriceDto,
  BarcodePriceInput,
  CostedRecipeDto,
  CreateRecipeInput,
  RecipeDetailDto,
  RecipeDto,
  RecipePatchInput,
  RecipeQuery,
  VerifyRecipeInput,
} from './contracts.js';
import { costRecipe } from './recipe.costing.js';
import { RecipePersistence } from './recipe.persistence.js';
export const RECIPE_COMMIT_EFFECTS = Symbol('RECIPE_COMMIT_EFFECTS');
export const RECIPE_SEARCH = Symbol('RECIPE_SEARCH');
@Injectable()
export class RecipeService {
  private readonly persistence: RecipePersistence;
  private readonly audit: DomainAudit;
  private readonly afterCommit: CommitEffect | undefined;
  private readonly searchForCountry: typeof searchProductForCountry;

  constructor(
    @Inject(RecipePersistence)
    persistence: RecipePersistence,
    @Inject(DomainAudit)
    audit: DomainAudit = new DomainAudit(),
    @Optional()
    @Inject(RECIPE_COMMIT_EFFECTS)
    afterCommit?: CommitEffect,
    @Optional()
    @Inject(RECIPE_SEARCH)
    searchForCountry: typeof searchProductForCountry = searchProductForCountry,
  ) {
    this.persistence = persistence;
    this.audit = audit;
    this.afterCommit = afterCommit;
    this.searchForCountry = searchForCountry;
  }

  inTransaction(
    transaction: DatabaseTransaction,
    afterCommit: CommitEffect,
  ): RecipeService {
    return new RecipeService(
      new RecipePersistence(transaction),
      this.audit,
      afterCommit,
      this.searchForCountry,
    );
  }

  private async committed(effect: () => Promise<void>): Promise<void> {
    if (this.afterCommit) this.afterCommit(effect);
    else await effect();
  }

  async archiveRecipe(actor: ActorContext, id: string): Promise<{ ok: true }> {
    requireShopPermission(actor, 'recipes.archive');
    const archived = await this.persistence.archiveRecipe(actor.shop.id, id);
    if (!archived) return { ok: true };

    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'RECIPE_ARCHIVED',
        resourceId: id,
        ipAddress: actor.ipAddress,
      });
      actor.log.info(
        { event: 'recipe_archived', recipeId: id },
        'recipe archived',
      );
    });
    return { ok: true };
  }
  async manualProduct(
    actor: ActorContext,
    id: string,
    input: z.infer<typeof manualProductSchema>,
  ) {
    requireShopPermission(actor, 'recipes.edit');
    await this.persistence.assertRecipe(actor.shop.id, id);
    const [usage] = convertEditedIngredients([
      {
        extractedName: input.name,
        rawMaterialName: input.rawMaterialName,
        quantity: input.quantity,
        rawSrcUnit: input.rawSrcUnit,
      },
    ]);
    if (!usage) {
      throw new Error('Ingredient conversion returned no entry');
    }
    return {
      product: await this.persistence.manualProduct(
        actor.shop.id,
        prepareManualProduct(input),
      ),
      usage,
    };
  }
  async barcodePrice(
    actor: ActorContext,
    id: string,
    input: BarcodePriceInput,
  ): Promise<{ price: BarcodePriceDto }> {
    requireShopPermission(actor, 'recipes.edit');
    await this.persistence.assertRecipe(actor.shop.id, id);
    const countryCode = actor.shop.countryCode;
    const { price, quantity } = await prepareBarcodePrice(
      input,
      this.searchForCountry(countryCode),
    );
    const priceId = await this.persistence.barcodePrice(countryCode, price);
    return {
      price: {
        id: priceId,
        rawName: price.rawName,
        sku: price.sku,
        rawMaterialName: price.rawMaterialName,
        rawSrcUnit: price.rawSrcUnit,
        srcUnit: price.srcUnit,
        baseUnit: price.baseUnit,
        baseUnitAmount: price.baseUnitAmount,
        baseUnitCost: price.baseUnitCost,
        quantity,
      },
    };
  }

  async createRecipe(
    actor: ActorContext,
    input: CreateRecipeInput,
  ): Promise<{ recipe: RecipeDto }> {
    requireShopPermission(actor, 'recipes.create');
    const recipe = await this.persistence.createRecipe(actor.shop.id, input);
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'RECIPE_CREATED',
        resourceId: recipe.id,
        ipAddress: actor.ipAddress,
      });
      actor.log.info(
        { event: 'recipe_created', recipeId: recipe.id },
        'recipe created',
      );
    });
    return { recipe };
  }

  async editRecipe(
    actor: ActorContext,
    id: string,
    input: RecipePatchInput,
  ): Promise<{ recipe: RecipeDto }> {
    requireShopPermission(actor, 'recipes.edit');
    const { ingredients, gallery, ...metadata } = input;
    const recipe = await this.persistence.editRecipe(
      actor.shop.id,
      id,
      metadata,
      ingredients && convertEditedIngredients(ingredients),
      gallery,
      actor.traceId,
    );
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'RECIPE_UPDATED',
        resourceId: id,
        ipAddress: actor.ipAddress,
      });
      actor.log.info(
        { event: 'recipe_updated', recipeId: id },
        'recipe updated',
      );
    });
    return { recipe };
  }

  async verifyRecipe(
    actor: ActorContext,
    id: string,
    input: VerifyRecipeInput,
  ): Promise<{ recipe: RecipeDto }> {
    requireShopPermission(actor, 'recipes.verify');
    if (input.ingredients) requireShopPermission(actor, 'recipes.edit');
    const recipe = await this.persistence.verifyRecipe(
      actor.shop.id,
      id,
      input,
    );
    await this.committed(async () => {
      await this.audit.record(actor, {
        shopId: actor.shop.id,
        userId: actor.user.id,
        eventType: 'RECIPE_UPDATED',
        resourceId: id,
        ipAddress: actor.ipAddress,
        metadata: { action: 'verify' },
      });
      actor.log.info(
        { event: 'recipe_verified', recipeId: id },
        'recipe verified',
      );
    });
    return { recipe };
  }

  private costing(actor: ActorContext, recipe: RecipeDto) {
    return costRecipe(
      actor.shop.id,
      recipe,
      actor.shop.targetProfitMargin,
      actor.shop.hourlyLaborCost,
      this.persistence.database,
    );
  }

  async recipes(
    actor: ActorContext,
    query: RecipeQuery,
  ): Promise<{ recipes: CostedRecipeDto[] }> {
    requireShopPermission(actor, 'recipes.view');
    const rows = await this.persistence.listRecipes(actor.shop.id, query);
    return {
      recipes: await Promise.all(
        rows.map(async (recipe) => {
          const { orderPricing, orderPricingError, ...costing } =
            await this.costing(actor, recipe);
          return { ...recipe, costing, orderPricing, orderPricingError };
        }),
      ),
    };
  }

  async recipe(
    actor: ActorContext,
    id: string,
  ): Promise<{ recipe: RecipeDetailDto }> {
    requireShopPermission(actor, 'recipes.view');
    const recipe = await this.persistence.recipe(actor.shop.id, id);
    const { orderPricing, orderPricingError, ...costing } = await this.costing(
      actor,
      recipe,
    );
    const sources = await this.persistence.recipeSources(actor.shop.id, id);
    return {
      recipe: { ...recipe, costing, orderPricing, orderPricingError, sources },
    };
  }
}
