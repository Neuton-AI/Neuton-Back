import { Body, Controller, Get, Inject, Post, UseGuards } from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { CategoriesService } from './categories.service.js';
import { createCategorySchema } from './contracts.js';
@Controller('api/v1')
@UseGuards(ShopGuard)
export class CategoriesController {
  private readonly categoriesService: CategoriesService;

  constructor(@Inject(CategoriesService) categoriesService: CategoriesService) {
    this.categoriesService = categoriesService;
  }

  @Get('categories')
  categories(@CurrentActor() actor: ActorContext) {
    return this.categoriesService.categories(actor);
  }

  @Post('categories')
  createCategory(@CurrentActor() actor: ActorContext, @Body() body: unknown) {
    return this.categoriesService.createCategory(
      actor,
      parseRequest(createCategorySchema, body),
    );
  }
}
