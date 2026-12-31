import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { type Database, db } from '../../db/client.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { getShopPermissions } from '../identity/authorization.js';
import type { ShopRole } from '../identity/contracts.js';
import {
  type ChangesRequest,
  type DocumentKind,
  type ParsedSyncMutation,
  readableDocumentKinds,
} from './contracts.js';
export const SYNC_DATABASE = Symbol('SYNC_DATABASE');
const changesPageSize = 500;
export type SyncTransaction = Parameters<
  Parameters<Database['transaction']>[0]
>[0];
@Injectable()
export class SyncPersistence {
  readonly database: Database;

  constructor(@Inject(SYNC_DATABASE) database: Database = db) {
    this.database = database;
  }
  async version(
    shopId: string,
    kind: DocumentKind,
    id: string,
  ): Promise<number | undefined> {
    const rows = await this.database.execute(
      sql`select updated_at from document_versions where shop_id=${shopId}::uuid and kind=${kind} and id=${id}::uuid`,
    );
    return rows[0] ? Number(rows[0].updated_at) : undefined;
  }
  async changes(
    shopId: string,
    userId: string,
    { cursor, accessKey, page }: ChangesRequest,
  ) {
    return this.database.transaction(
      async (tx) => {
        const [scope] = await tx.execute<{
          revision: string;
          membership: string;
          role: ShopRole;
        }>(sql`
        select s.sync_revision::text as revision, m.id as membership, m.role
        from shops s join shop_members m on m.shop_id = s.id
        where s.id = ${shopId}::uuid and m.user_id = ${userId}::uuid
      `);
        if (!scope) throw forbidden();
        const kinds = readableDocumentKinds(scope.role);
        if (!kinds.length) throw forbidden();
        const currentKey = createHash('sha256')
          .update(
            JSON.stringify([
              scope.membership,
              scope.role,
              getShopPermissions(scope.role).sort(),
            ]),
          )
          .digest('hex');
        const through = page?.through ?? scope.revision;
        const reset = {
          status: 'reset' as const,
          accessKey: currentKey,
          kinds,
        };
        if (accessKey && accessKey !== currentKey) {
          return { ...reset, resetReason: 'access_scope_changed' as const };
        }
        if (BigInt(through) > BigInt(scope.revision)) {
          return { ...reset, resetReason: 'page_out_of_range' as const };
        }
        if (cursor && BigInt(cursor) > BigInt(through)) {
          return { ...reset, resetReason: 'cursor_out_of_range' as const };
        }
        const response = {
          status: 'changes' as const,
          accessKey: currentKey,
          kinds,
          cursor: through,
        };
        if (cursor === through)
          return { ...response, documents: [], page: null };

        const after = page?.after;
        const lower =
          cursor === undefined
            ? sql``
            : sql`and change_revision > ${cursor}::bigint`;
        const position = after
          ? sql`and (change_revision, kind, id) >
        (${after.revision}::bigint, ${after.kind}, ${after.id}::uuid)`
          : sql``;
        const rows = await tx.execute<{
          kind: DocumentKind;
          id: string;
          updated_at: string;
          deleted: boolean;
          revision: string;
        }>(sql`
        select kind, id, updated_at, deleted, change_revision::text as revision
        from document_versions
        where shop_id = ${shopId}::uuid and change_revision <= ${through}::bigint
          and kind in (${sql.join(
            kinds.map((kind) => sql`${kind}`),
            sql`, `,
          )})
          ${lower} ${position}
        order by change_revision, kind, id
        limit ${changesPageSize + 1}
      `);
        const batch = rows.slice(0, changesPageSize);
        const last = batch.at(-1);
        return {
          ...response,
          documents: batch.map(({ kind, id, updated_at, deleted }) => ({
            kind,
            id,
            updatedAt: Number(updated_at),
            deleted,
          })),
          page:
            rows.length > changesPageSize && last
              ? {
                  through,
                  after: {
                    revision: last.revision,
                    kind: last.kind,
                    id: last.id,
                  },
                }
              : null,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  async mutate(
    actor: { shopId: string; userId: string },
    input: ParsedSyncMutation,
    operation: (tx: SyncTransaction) => Promise<unknown>,
  ) {
    const signature = JSON.stringify({
      path: input.path,
      method: input.method,
      body: input.body ?? null,
      version: input.parsedVersion,
      ...(input.documentId === null ? {} : { baseVersion: input.baseVersion }),
    });
    return this.database.transaction(async (tx) => {
      if (input.transactionIsolation === 'serializable') {
        await tx.setTransaction({ isolationLevel: 'serializable' });
      }
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${actor.shopId},161))`,
      );
      const previous = await tx.execute(
        sql`select *, request=${signature}::jsonb as matches from document_mutations where shop_id=${actor.shopId}::uuid and id=${input.id}::uuid`,
      );
      if (previous[0]) {
        if (previous[0].user_id !== actor.userId || !previous[0].matches)
          throw conflict('Sync request ID was already used');
        return {
          status: Number(previous[0].status),
          body: previous[0].response,
        };
      }
      if (input.documentId) {
        const table = {
          receipt: 'receipts',
          recipe: 'recipes',
          order: 'orders',
        }[input.kind];
        const locked = await tx.execute(
          sql`select id from ${sql.identifier(table)} where shop_id=${actor.shopId}::uuid and id=${input.documentId}::uuid for update`,
        );
        const versions = await tx.execute(
          sql`select * from document_versions where shop_id=${actor.shopId}::uuid and kind=${input.kind} and id=${input.documentId}::uuid`,
        );
        const current = versions[0];
        if (
          (!locked[0] && !current) ||
          (input.requireExistingDocument && (!locked[0] || current?.deleted))
        ) {
          throw notFound('Document not found');
        }
        if (
          !locked[0] ||
          !current ||
          current.deleted ||
          Number(current.updated_at) !== input.baseVersion ||
          Number(current.updated_at) >= input.parsedVersion
        ) {
          return { status: 200, body: { syncConflict: true } };
        }
      }
      await tx.execute(
        sql`select set_config('neuton.sync_version',${String(input.parsedVersion)},true)`,
      );
      await tx.execute(
        sql`select set_config('neuton.sync_document_id',${input.documentId ?? ''},true)`,
      );
      const body = await operation(tx);
      await tx.execute(
        sql`insert into document_mutations(shop_id,id,user_id,request,response,status) values (${actor.shopId}::uuid,${input.id}::uuid,${actor.userId}::uuid,${signature}::jsonb,${JSON.stringify(body)}::jsonb,${input.status})`,
      );
      return { status: input.status, body };
    });
  }
}
