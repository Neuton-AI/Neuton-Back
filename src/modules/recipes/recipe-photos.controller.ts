import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { recipeIdSchema } from './contracts.js';
import {
  recipePhotoIdParamsSchema,
  recipePhotoPresignSchema,
} from './recipe-photos.contracts.js';
import { RecipePhotosService } from './recipe-photos.service.js';

@Controller('api/v1')
@UseGuards(ShopGuard)
export class RecipePhotosController {
  private readonly photos: RecipePhotosService;

  constructor(@Inject(RecipePhotosService) photos: RecipePhotosService) {
    this.photos = photos;
  }

  @Post('recipes/:id/photos/presign')
  @HttpCode(200)
  presign(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
  ) {
    const { id } = parseRequest(recipeIdSchema, params);
    return this.photos.presign(
      actor,
      id,
      parseRequest(recipePhotoPresignSchema, body),
    );
  }

  @Post('recipes/:id/photos/:photoId/stage')
  @HttpCode(200)
  stage(@CurrentActor() actor: ActorContext, @Param() params: unknown) {
    const { id, photoId } = parseRequest(recipePhotoIdParamsSchema, params);
    return this.photos.stage(actor, id, photoId);
  }

  @Post('recipes/:id/photos/:photoId/download-url')
  @HttpCode(200)
  downloadUrl(@CurrentActor() actor: ActorContext, @Param() params: unknown) {
    const { id, photoId } = parseRequest(recipePhotoIdParamsSchema, params);
    return this.photos.downloadUrl(actor, id, photoId);
  }
}
