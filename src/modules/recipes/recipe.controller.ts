import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { parseRequest } from '../../http/parse-request.js';
import type { HttpRequest } from '../../http/request-context.js';
import { sendMutation, syncMutation } from '../../http/sync-mutation.js';
import { manualProductSchema } from '../../lib/manualProduct.js';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { SyncService } from '../sync/sync.service.js';
import {
  barcodePriceSchema,
  recipeIdSchema,
  recipePatchSchema,
  recipeQuerySchema,
  recipeSchema,
  verifyRecipeSchema,
} from './contracts.js';
import { RecipeService } from './recipe.service.js';
@Controller('api/v1')
@UseGuards(ShopGuard)
export class RecipeController {
  private readonly recipeService: RecipeService;
  private readonly sync: SyncService;

  constructor(
    @Inject(RecipeService) recipeService: RecipeService,
    @Inject(SyncService) sync: SyncService,
  ) {
    this.recipeService = recipeService;
    this.sync = sync;
  }

  @Post('recipes/:id/archive')
  @HttpCode(200)
  async archiveRecipe(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = parseRequest(recipeIdSchema, params).id;
    const mutation = syncMutation(request, 'recipe', id, 'recipes.archive');
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit) => {
        return this.recipeService
          .inTransaction(tx, afterCommit)
          .archiveRecipe(actor, id);
      },
    );
    return sendMutation(response, result);
  }
  @Post('recipes/:id/manual-product')
  manualProduct(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
  ) {
    return this.recipeService.manualProduct(
      actor,
      parseRequest(recipeIdSchema, params).id,
      parseRequest(manualProductSchema, body),
    );
  }
  @Post('recipes/:id/barcode-price')
  @HttpCode(200)
  barcodePrice(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
  ) {
    return this.recipeService.barcodePrice(
      actor,
      parseRequest(recipeIdSchema, params).id,
      parseRequest(barcodePriceSchema, body),
    );
  }

  @Get('recipes')
  recipes(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.recipeService.recipes(
      actor,
      parseRequest(recipeQuerySchema, query),
    );
  }

  @Post('recipes')
  createRecipe(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    return this.recipeService.createRecipe(
      actor,
      parseRequest(recipeSchema, body),
    );
  }

  @Get('recipes/:id')
  recipe(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Req() request: HttpRequest,
  ) {
    const id = parseRequest(recipeIdSchema, params).id;
    const read = () => this.recipeService.recipe(actor, id);
    return request.headers['x-sync-snapshot'] === 'true'
      ? this.sync.snapshot(actor, 'recipe', id, read)
      : read();
  }

  @Patch('recipes/:id')
  async editRecipe(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = parseRequest(recipeIdSchema, params).id;
    const input = parseRequest(recipePatchSchema, body);
    const result = await this.sync.mutate(
      actor,
      syncMutation(request, 'recipe', id, 'recipes.edit'),
      async (tx, afterCommit) => {
        return this.recipeService
          .inTransaction(tx, afterCommit)
          .editRecipe(actor, id, input);
      },
    );
    return sendMutation(response, result);
  }

  @Post('recipes/:id/verify')
  @HttpCode(200)
  async verifyRecipe(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = parseRequest(recipeIdSchema, params).id;
    const input = parseRequest(verifyRecipeSchema, body);
    if (input.ingredients) requireShopPermission(actor, 'recipes.edit');
    const result = await this.sync.mutate(
      actor,
      syncMutation(request, 'recipe', id, 'recipes.verify'),
      async (tx, afterCommit) => {
        return this.recipeService
          .inTransaction(tx, afterCommit)
          .verifyRecipe(actor, id, input);
      },
    );
    return sendMutation(response, result);
  }
}
