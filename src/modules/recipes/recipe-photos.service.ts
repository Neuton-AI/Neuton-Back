import { Inject, Injectable } from '@nestjs/common';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type {
  PresignedRecipePhotoDto,
  RecipePhotoPresignInput,
  StagedRecipePhotoDto,
} from './recipe-photos.contracts.js';
import { RecipePhotosPersistence } from './recipe-photos.persistence.js';

@Injectable()
export class RecipePhotosService {
  private readonly persistence: RecipePhotosPersistence;

  constructor(
    @Inject(RecipePhotosPersistence)
    persistence: RecipePhotosPersistence,
  ) {
    this.persistence = persistence;
  }

  presign(
    actor: ActorContext,
    recipeId: string,
    body: RecipePhotoPresignInput,
  ): Promise<PresignedRecipePhotoDto> {
    requireShopPermission(actor, 'recipes.edit');
    return this.persistence.presign({
      shopId: actor.shop.id,
      recipeId,
      userId: actor.user.id,
      traceId: actor.traceId,
      body,
    });
  }

  stage(
    actor: ActorContext,
    recipeId: string,
    photoId: string,
  ): Promise<StagedRecipePhotoDto> {
    requireShopPermission(actor, 'recipes.edit');
    return this.persistence.stage({
      shopId: actor.shop.id,
      recipeId,
      photoId,
      traceId: actor.traceId,
    });
  }

  downloadUrl(
    actor: ActorContext,
    recipeId: string,
    photoId: string,
  ): Promise<{ url: string; expiresIn: number }> {
    requireShopPermission(actor, 'recipes.view');
    return this.persistence.downloadUrl({
      shopId: actor.shop.id,
      recipeId,
      photoId,
    });
  }
}
