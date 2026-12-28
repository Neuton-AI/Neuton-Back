import { Inject, Injectable, Optional } from '@nestjs/common';
import type { DatabaseTransaction } from '../../db/types.js';
import { requireActorRole } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import { CategoriesPersistence } from './categories.persistence.js';
import type { CategoryDto, CreateCategoryInput } from './contracts.js';

const CATEGORIES_COMMIT_EFFECTS = Symbol('CATEGORIES_COMMIT_EFFECTS');
type AfterCommit = (effect: () => Promise<void>) => void;
@Injectable()
export class CategoriesService {
  private readonly persistence: CategoriesPersistence;
  private readonly afterCommit: AfterCommit | undefined;

  constructor(
    @Inject(CategoriesPersistence) persistence: CategoriesPersistence,
    @Optional() @Inject(CATEGORIES_COMMIT_EFFECTS) afterCommit?: AfterCommit,
  ) {
    this.persistence = persistence;
    this.afterCommit = afterCommit;
  }
  inTransaction(
    transaction: DatabaseTransaction,
    afterCommit: AfterCommit,
  ): CategoriesService {
    return new CategoriesService(
      new CategoriesPersistence(transaction),
      afterCommit,
    );
  }

  private async committed(effect: () => Promise<void>): Promise<void> {
    if (this.afterCommit) this.afterCommit(effect);
    else await effect();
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
    await this.committed(() => {
      actor.log.info(
        { event: 'category_created', categoryId: category.id },
        'category created',
      );
      return Promise.resolve();
    });
    return { category };
  }

  async categories(
    actor: ActorContext,
  ): Promise<{ categories: CategoryDto[] }> {
    requireActorRole(actor, ['owner', 'admin', 'member']);
    return { categories: await this.persistence.listCategories(actor.shop.id) };
  }
}
