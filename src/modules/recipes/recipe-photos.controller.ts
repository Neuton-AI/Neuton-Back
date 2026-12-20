import { Body, Controller, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { ShopGuard } from '../identity/shop.guard.js';
import { CurrentActor } from '../identity/current-actor.js';
import type { ActorContext } from '../identity/contracts.js';
import { recipeIdSchema } from './contracts.js';
import {
  recipePhotoIdParamsSchema,
  recipePhotoPresignSchema,
} from './recipe-photos.contracts.js';
import { RecipePhotosService } from './recipe-photos.service.js';

@Controller('api/v1')
@UseGuards(ShopGuard)
export class RecipePhotosController {
  constructor(
    @Inject(RecipePhotosService)
    private readonly photos: RecipePhotosService,
  ) {}

  @Post('recipes/:id/photos/presign')
  @HttpCode(200)
  presign(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
  ) {
    const { id } = recipeIdSchema.parse(params);
    return this.photos.presign(actor, id, recipePhotoPresignSchema.parse(body));
  }

  @Post('recipes/:id/photos/:photoId/stage')
  @HttpCode(200)
  stage(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
  ) {
    const { id, photoId } = recipePhotoIdParamsSchema.parse(params);
    return this.photos.stage(actor, id, photoId);
  }

  @Post('recipes/:id/photos/:photoId/download-url')
  @HttpCode(200)
  downloadUrl(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
  ) {
    const { id, photoId } = recipePhotoIdParamsSchema.parse(params);
    return this.photos.downloadUrl(actor, id, photoId);
  }
}
