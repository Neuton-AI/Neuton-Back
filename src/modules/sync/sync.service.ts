import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { parseRequest } from '../../http/parse-request.js';
import { setSyncCompletion } from '../../http/request-context.js';
import { AppError, badRequest, forbidden, notFound } from '../../lib/errors.js';
import { getSafeErrorDiagnostics } from '../../lib/logger/diagnostics.js';
import { retryTransaction } from '../../lib/transactionRetry.js';
import { requireShopPermission } from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import {
  type ChangesRequest,
  type DocumentKind,
  documentReadPermissions,
  type ParsedSyncMutation,
  type SyncMutation,
  syncVersionSchema,
} from './contracts.js';
import { SyncPersistence, type SyncTransaction } from './sync.persistence.js';
export type CommitEffect = (effect: () => Promise<void>) => void;
type MutationOperation<T> = (
  tx: SyncTransaction,
  afterCommit: CommitEffect,
  version: number,
) => Promise<T>;
@Injectable()
export class SyncService {
  private readonly persistence: SyncPersistence;

  constructor(@Inject(SyncPersistence) persistence: SyncPersistence) {
    this.persistence = persistence;
  }
  async changes(actor: ActorContext, request: ChangesRequest) {
    setSyncCompletion(actor, { operation: 'sync.changes' });
    const response = await this.persistence.changes(
      actor.shop.id,
      actor.user.id,
      request,
    );
    if (response.status === 'reset') {
      const { resetReason, ...body } = response;
      setSyncCompletion(actor, {
        operation: 'sync.changes',
        syncOutcome: 'reset',
        reason: resetReason,
        pageCount: 0,
        documentCount: 0,
        hasMore: false,
      });
      return body;
    }
    setSyncCompletion(actor, {
      operation: 'sync.changes',
      syncOutcome:
        response.documents.length || response.page ? 'changes' : 'unchanged',
      pageCount: 1,
      documentCount: response.documents.length,
      hasMore: response.page !== null,
    });
    return response;
  }
  async snapshot<T extends object>(
    actor: ActorContext,
    kind: DocumentKind,
    id: string,
    read: () => Promise<T>,
  ) {
    setSyncCompletion(actor, { operation: 'sync.snapshot' });
    requireShopPermission(actor, documentReadPermissions[kind]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.persistence.version(actor.shop.id, kind, id);
      if (before === undefined) throw notFound('Document not found');
      const document = await read();
      const after = await this.persistence.version(actor.shop.id, kind, id);
      if (before === after) return { ...document, syncVersion: after };
    }
    throw new AppError(
      503,
      'SYNC_SNAPSHOT_RETRY',
      'Document changed during download; retry sync',
    );
  }
  async mutate<T>(
    actor: ActorContext,
    input: Omit<SyncMutation, 'action'> & Partial<Pick<SyncMutation, 'action'>>,
    operation: MutationOperation<T>,
  ): Promise<{ status: number; body: unknown }> {
    setSyncCompletion(actor, { operation: 'sync.mutation' });
    const { action, projectResponse } = input;
    if (!action) throw forbidden();
    requireShopPermission(actor, action.permission);
    let result: Awaited<ReturnType<SyncService['commitMutation']>>;
    try {
      result = await this.commitMutation(
        actor,
        { ...input, action },
        operation,
      );
    } catch (error) {
      if (
        projectResponse &&
        error instanceof AppError &&
        error.details !== undefined
      ) {
        throw new AppError(
          error.statusCode,
          error.code,
          error.message,
          projectResponse(actor, error.details),
        );
      }
      throw error;
    }
    const response = projectResponse
      ? { ...result, body: projectResponse(actor, result.body) }
      : result;
    const body = result.body;
    const conflict =
      typeof body === 'object' &&
      body !== null &&
      'syncConflict' in body &&
      body.syncConflict === true;
    setSyncCompletion(actor, {
      operation: 'sync.mutation',
      syncOutcome: conflict ? 'conflict' : 'applied',
    });
    return response;
  }

  private async commitMutation<T>(
    actor: ActorContext,
    input: SyncMutation,
    operation: MutationOperation<T>,
  ): Promise<{ status: number; body: unknown }> {
    const { mutationId, version, baseVersion, documentId, ...request } = input;
    if (documentId === null && baseVersion !== undefined) {
      throw badRequest('A create mutation has no base version');
    }
    const id = parseRequest(z.guid(), mutationId);
    setSyncCompletion(actor, { operation: 'sync.mutation', mutationId: id });
    const parsedVersion = parseRequest(syncVersionSchema, version);
    const parsed: ParsedSyncMutation = {
      ...request,
      id,
      parsedVersion,
      ...(documentId === null
        ? { documentId }
        : {
            documentId,
            baseVersion: parseRequest(syncVersionSchema, baseVersion),
          }),
    };
    const effects: Array<() => Promise<void>> = [];
    let attempts = 0;
    const run = () => {
      effects.length = 0;
      attempts++;
      if (attempts > 1 && input.kind !== 'order') {
        actor.log.info(
          {
            event: 'sync_transaction_retry',
            kind: input.kind,
            attempt: attempts,
          },
          'retrying rolled-back sync transaction',
        );
      }
      return this.persistence.mutate(
        { shopId: actor.shop.id, userId: actor.user.id },
        parsed,
        (tx) =>
          operation(
            tx,
            (effect) => {
              effects.push(effect);
            },
            parsedVersion,
          ),
      );
    };
    const result =
      input.transactionIsolation === 'serializable'
        ? await retryTransaction(run)
        : await run();
    for (const effect of effects) {
      try {
        await effect();
      } catch (error) {
        if (input.kind === 'order') {
          const operation = 'order.sync_mutation';
          actor.log.event(
            {
              ...getSafeErrorDiagnostics(error, {
                operation,
                errorCode: 'POST_COMMIT_FAILED',
              }),
              event: 'independent_failure_recorded',
              timestamp: new Date().toISOString(),
              level: 'error',
              operation,
              outcome: 'failure',
              failureKind: 'post_commit',
              reason: 'post_commit_failed',
            },
            {
              requestId: actor.requestId,
              userId: actor.user.id,
              shopId: actor.shop.id,
              mutationId: id,
            },
          );
        } else {
          actor.log.error(
            { event: 'sync_commit_effect_failed' },
            'post-commit effect failed',
          );
        }
      }
    }
    if (input.kind !== 'order') {
      actor.log.info(
        { event: 'sync_mutation_completed', kind: input.kind, mutationId: id },
        'sync mutation completed',
      );
    }
    return result;
  }
}
