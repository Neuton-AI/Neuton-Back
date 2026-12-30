import { Inject, Injectable } from '@nestjs/common';
import type { DatabaseTransaction } from '../../db/types.js';
import { requireActorRole } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import { CategoriesPersistence } from './categories.persistence.js';
import type { CategoryDto, CreateCategoryInput } from './contracts.js';

@Injectable()
export class CategoriesService {
  private readonly persistence: CategoriesPersistence;

  constructor(
    @Inject(CategoriesPersistence) persistence: CategoriesPersistence,
  ) {
    this.persistence = persistence;
  }
  inTransaction(transaction: DatabaseTransaction): CategoriesService {
    return new CategoriesService(new CategoriesPersistence(transaction));
  }

  async createCategory(
    actor: ActorContext,
    input: CreateCategoryInput,
  ): Promise<{ category: CategoryDto }> {
    requireActorRole(actor, ['owner', 'admin']);
    const category = await this.persistence.createCategory(
      actor.shop.id,
      input.name,
    );
    return { category };
  }

  async categories(
    actor: ActorContext,
  ): Promise<{ categories: CategoryDto[] }> {
    requireActorRole(actor, ['owner', 'admin', 'member']);
    return { categories: await this.persistence.listCategories(actor.shop.id) };
  }
}
