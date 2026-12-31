import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { bindRequestEntity } from '../../http/request-context.js';
import { type AuditInput, recordAudit } from '../../lib/audit.js';
import { getSafeErrorDiagnostics } from '../../lib/logger/diagnostics.js';
import { requireShopPermission } from '../identity/authorization.js';

const uuidSchema = z.uuid();

import type { ActorContext } from '../identity/contracts.js';
import type {
  ReceiptPatchInput,
  ReceiptQuery,
  ReceiptStatusDto,
  VerifyReceiptInput,
} from './contracts.js';
import {
  ReceiptsPersistence,
  type ReceiptTransaction,
} from './receipts.persistence.js';

const RECEIPTS_COMMIT_EFFECTS = Symbol('RECEIPTS_COMMIT_EFFECTS');
export const RECEIPTS_AUDIT = Symbol('RECEIPTS_AUDIT');
export type ReceiptAfterCommit = (effect: () => Promise<void>) => void;
@Injectable()
export class ReceiptsService {
  private readonly persistence: ReceiptsPersistence;
  private readonly afterCommit?: ReceiptAfterCommit;
  private readonly record: typeof recordAudit;

  constructor(
    @Inject(ReceiptsPersistence) persistence: ReceiptsPersistence,
    @Optional()
    @Inject(RECEIPTS_COMMIT_EFFECTS)
    afterCommit?: ReceiptAfterCommit,
    @Optional()
    @Inject(RECEIPTS_AUDIT)
    record: typeof recordAudit = recordAudit,
  ) {
    this.persistence = persistence;
    this.afterCommit = afterCommit;
    this.record = record;
  }
  inTransaction(tx: ReceiptTransaction, afterCommit: ReceiptAfterCommit) {
    return new ReceiptsService(
      new ReceiptsPersistence(tx),
      afterCommit,
      this.record,
    );
  }
  private async audit(
    actor: ActorContext,
    input: Omit<AuditInput, 'shopId' | 'userId' | 'ipAddress'>,
  ) {
    const effect = async () => {
      try {
        await this.record({
          ...input,
          shopId: actor.shop.id,
          userId: actor.user.id,
          ipAddress: actor.ipAddress,
        });
      } catch (error) {
        const operation =
          input.eventType === 'RECEIPT_PROCESSED'
            ? 'receipt.verify'
            : 'receipt.edit';
        const receiptId = uuidSchema.safeParse(input.resourceId).data;
        actor.log.event(
          {
            ...getSafeErrorDiagnostics(error, {
              operation,
              errorCode: 'AUDIT_WRITE_FAILED',
            }),
            event: 'independent_failure_recorded',
            timestamp: new Date().toISOString(),
            level: 'error',
            operation,
            outcome: 'failure',
            failureKind: 'audit',
            reason: 'audit_write_failed',
          },
          {
            requestId: actor.requestId,
            userId: actor.user.id,
            shopId: actor.shop.id,
            ...(receiptId ? { receiptId } : {}),
          },
        );
      }
    };
    if (this.afterCommit) this.afterCommit(effect);
    else await effect();
  }
  async list(actor: ActorContext, query: ReceiptQuery) {
    requireShopPermission(actor, 'receipts.view');
    return { receipts: await this.persistence.list(actor.shop.id, query) };
  }
  async detail(actor: ActorContext, id: string) {
    requireShopPermission(actor, 'receipts.view');
    return { receipt: await this.persistence.detail(actor.shop.id, id) };
  }
  async status(actor: ActorContext, id: string): Promise<ReceiptStatusDto> {
    requireShopPermission(actor, 'receipts.view');
    return this.persistence.status(actor.shop.id, id);
  }
  async pending(actor: ActorContext) {
    requireShopPermission(actor, 'receipts.view');
    return { pending: await this.persistence.pending(actor.shop.id) };
  }
  async edit(actor: ActorContext, id: string, input: ReceiptPatchInput) {
    requireShopPermission(actor, 'receipts.edit_draft');
    bindRequestEntity(actor, { receiptId: id });
    const receipt = await this.persistence.edit(actor.shop.id, id, input);
    await this.audit(actor, { eventType: 'RECEIPT_UPDATED', resourceId: id });
    return { receipt };
  }
  async verify(actor: ActorContext, id: string, input: VerifyReceiptInput) {
    requireShopPermission(actor, 'receipts.verify');
    bindRequestEntity(actor, { receiptId: id });
    const outcome = await this.persistence.verify(
      actor.shop.id,
      actor.user.id,
      id,
      input,
    );
    await this.audit(actor, {
      eventType: 'RECEIPT_PROCESSED',
      resourceId: id,
      metadata: { accepted: outcome.accepted, rejected: outcome.rejected },
    });
    return outcome;
  }
}
