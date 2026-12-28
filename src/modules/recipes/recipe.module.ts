import { Module } from '@nestjs/common';
import { db } from '../../db/client.js';
import { DomainAudit } from '../../lib/domainAudit.js';
import { searchProductForCountry } from '../../lib/supermarket/product-search.js';
import { IdentityModule } from '../identity/identity.module.js';
import { SyncModule } from '../sync/sync.module.js';
import { RecipeController } from './recipe.controller.js';
import { RECIPE_DATABASE, RecipePersistence } from './recipe.persistence.js';
import { RECIPE_SEARCH, RecipeService } from './recipe.service.js';
import { RecipePhotosController } from './recipe-photos.controller.js';
import {
  defaultRecipePhotoStorage,
  RECIPE_PHOTO_DATABASE,
  RECIPE_PHOTO_STORAGE,
  RecipePhotosPersistence,
} from './recipe-photos.persistence.js';
import { RecipePhotosService } from './recipe-photos.service.js';
@Module({
  imports: [IdentityModule, SyncModule],
  controllers: [RecipeController, RecipePhotosController],
  providers: [
    { provide: RECIPE_DATABASE, useValue: db },
    { provide: RECIPE_SEARCH, useValue: searchProductForCountry },
    { provide: RECIPE_PHOTO_DATABASE, useValue: db },
    { provide: RECIPE_PHOTO_STORAGE, useValue: defaultRecipePhotoStorage },
    RecipePersistence,
    RecipeService,
    RecipePhotosPersistence,
    RecipePhotosService,
    DomainAudit,
  ],
  exports: [RecipeService, RecipePhotosService],
})
export class RecipeModule {}
