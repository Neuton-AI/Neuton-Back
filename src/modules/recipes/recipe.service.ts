import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ActorContext } from '../identity/contracts.js';
import { requireShopPermission } from '../identity/authorization.js';
import { DomainAudit } from '../../lib/domainAudit.js';
import { RecipePersistence } from './recipe.persistence.js';
import type { DatabaseTransaction } from '../../db/types.js';
import type { CommitEffect } from '../sync/sync.service.js';
import { convertEditedIngredients } from '../../lib/recipeEdits.js';
import { costRecipe } from './recipe.costing.js';
import { prepareManualProduct, type manualProductSchema } from '../../lib/manualProduct.js';
import { prepareBarcodePrice } from '../../lib/recipeBarcodePrice.js';
import { searchProductForCountry } from '../../lib/supermarket/product-search.js';
import { badRequest } from '../../lib/errors.js';
import type { z } from 'zod';
import type { BarcodePriceInput, BarcodePriceDto, CreateRecipeInput, RecipePatchInput, VerifyRecipeInput,
  RecipeQuery, CostedRecipeDto, RecipeDetailDto, RecipeDto } from './contracts.js';
export const RECIPE_COMMIT_EFFECTS = Symbol('RECIPE_COMMIT_EFFECTS');
export const RECIPE_SEARCH = Symbol('RECIPE_SEARCH');
@Injectable()
export class RecipeService {

  constructor(
    @Inject(RecipePersistence)
    private readonly persistence: RecipePersistence,
    @Inject(DomainAudit)
    private readonly audit: DomainAudit = new DomainAudit(),
    @Optional()
    @Inject(RECIPE_COMMIT_EFFECTS)
    private readonly afterCommit?: CommitEffect,
    @Optional()
    @Inject(RECIPE_SEARCH)
    private readonly searchForCountry: typeof searchProductForCountry = searchProductForCountry,
  ) {}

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

  async archiveRecipe(
    actor: ActorContext,
    id: string,
    versioned: boolean,
  ): Promise<{ ok: true; mode: 'soft' }> {
    requireShopPermission(actor, 'recipes.archive');
    const archived = await this.persistence.archiveRecipe(actor.shop.id, id, versioned);
    if (!archived) return { ok: true, mode: 'soft' };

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
    return { ok: true, mode: 'soft' };
  }
  async manualProduct(
    actor: ActorContext,
    id: string,
    input: z.infer<typeof manualProductSchema>,
  ) {
    requireShopPermission(actor, 'recipes.edit');
    await this.persistence.assertRecipe(actor.shop.id, id);
    return {
      product: await this.persistence.manualProduct(
        prepareManualProduct(input),
      ),
      usage: convertEditedIngredients([
        { rawName: input.name, quantity: input.quantity, rawSrcUnit: input.rawSrcUnit },
      ])[0]!,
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
    if (!countryCode) throw badRequest('Set a country for this shop to look up barcode prices');
    const { price, quantity } = await prepareBarcodePrice(input, this.searchForCountry(countryCode));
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
    const { ingredients, ...metadata } = input;
    const recipe = await this.persistence.editRecipe(
      actor.shop.id,
      id,
      metadata,
      ingredients && convertEditedIngredients(ingredients),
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
          const { orderPricing, orderPricingError, ...costing } = await this.costing(actor, recipe);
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
    const { orderPricing, orderPricingError, ...costing } = await this.costing(actor, recipe);
    const sources = await this.persistence.recipeSources(actor.shop.id, id);
    return { recipe: { ...recipe, costing, orderPricing, orderPricingError, sources } };
  }
}
