import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ActorContext } from '../identity/contracts.js';
import { requireShopPermission } from '../identity/authorization.js';
import { SyncPersistence, type SyncTransaction } from './sync.persistence.js';
import { documentReadPermissions, syncVersionSchema, type ChangesRequest, type DocumentKind, type SyncMutation } from './contracts.js';
import { retryTransaction } from '../../lib/transactionRetry.js';
import { AppError, badRequest, forbidden, notFound } from '../../lib/errors.js';
export type CommitEffect = (effect: () => Promise<void>) => void;
@Injectable()
export class SyncService {
  constructor(
    @Inject(SyncPersistence) private readonly persistence: SyncPersistence,
  ) {}
  changes(actor: ActorContext, request: ChangesRequest) {
    return this.persistence.changes(actor.shop.id, actor.user.id, request);
  }
  async snapshot<T extends object>(actor: ActorContext, kind: DocumentKind, id: string, read: () => Promise<T>) {
    requireShopPermission(actor, documentReadPermissions[kind]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.persistence.version(actor.shop.id, kind, id);
      if (before === undefined) throw notFound('Document not found');
      const document = await read();
      const after = await this.persistence.version(actor.shop.id, kind, id);
      if (before === after) return { ...document, syncVersion: after };
    }
    throw new AppError(503, 'SYNC_SNAPSHOT_RETRY', 'Document changed during download; retry sync');
  }
  async mutate<T>(
    actor: ActorContext,
    input: SyncMutation,
    operation: (tx?: SyncTransaction, afterCommit?: CommitEffect) => Promise<T>,
  ): Promise<{ status: number; body: unknown }> {
    if (!input.action) throw forbidden();
    requireShopPermission(actor, input.action.permission);
    const { projectResponse } = input;
    let result;
    try {
      result = await this.commitMutation(actor, input, operation);
    } catch (error) {
      if (projectResponse && error instanceof AppError && error.details !== undefined) {
        throw new AppError(error.statusCode, error.code, error.message, projectResponse(actor, error.details));
      }
      throw error;
    }
    if (!projectResponse) return result;
    return { ...result, body: projectResponse(actor, result.body) };
  }

  private async commitMutation<T>(
    actor: ActorContext,
    input: SyncMutation,
    operation: (tx?: SyncTransaction, afterCommit?: CommitEffect) => Promise<T>,
  ): Promise<{ status: number; body: unknown }> {
    if (input.requireVersionedEdit && (input.mutationId === undefined || input.baseVersion === undefined)) {
      throw badRequest('A mutation ID, revision, and base version are required');
    }
    if (input.mutationId === undefined)
      return { status: input.status, body: await operation() };
    const id = z.string().uuid().parse(input.mutationId),
      parsedVersion = syncVersionSchema.parse(input.version);
    const baseVersion = input.baseVersion === undefined ? undefined : syncVersionSchema.parse(input.baseVersion);
    const effects: Array<() => Promise<void>> = [];
    let attempts = 0;
    const run = () => {
      effects.length = 0;
      attempts++;
      if (attempts > 1) {
        actor.log.info({ event: 'sync_transaction_retry', kind: input.kind, attempt: attempts }, 'retrying rolled-back sync transaction');
      }
      return this.persistence.mutate(
        { shopId: actor.shop.id, userId: actor.user.id },
        { ...input, baseVersion, id, parsedVersion },
        (tx) => operation(tx, (effect) => {
          effects.push(effect);
        }),
      );
    };
    const result = input.transactionIsolation === 'serializable' ? await retryTransaction(run) : await run();
    for (const effect of effects) {
      try {
        await effect();
      } catch {
        actor.log.error(
          { event: 'sync_commit_effect_failed' },
          'post-commit effect failed',
        );
      }
    }
    actor.log.info(
      { event: 'sync_mutation_completed', kind: input.kind, mutationId: id },
      'sync mutation completed',
    );
    return result;
  }
}
