import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ActorContext } from '../modules/identity/contracts.js';
import { type AuditInput, recordAudit } from './audit.js';
import { getSafeErrorDiagnostics } from './logger/diagnostics.js';

const uuidSchema = z.uuid();

const auditOperationMap: Partial<Record<AuditInput['eventType'], string>> = {
  RECIPE_CREATED: 'recipe.create',
  RECIPE_ARCHIVED: 'recipe.archive',
  RECEIPT_PROCESSED: 'receipt.verify',
  RECEIPT_UPDATED: 'receipt.edit',
};

function resolveAuditOperation(input: AuditInput): string {
  if (input.eventType === 'RECIPE_UPDATED') {
    return input.metadata?.action === 'verify'
      ? 'recipe.verify'
      : 'recipe.edit';
  }
  return auditOperationMap[input.eventType] ?? 'http.request';
}

@Injectable()
export class DomainAudit {
  async record(actor: ActorContext, input: AuditInput): Promise<void> {
    try {
      await recordAudit(input);
    } catch (error) {
      const operation = resolveAuditOperation(input);
      const resourceUuid = uuidSchema.safeParse(input.resourceId).data;
      const isRecipe = input.eventType.startsWith('RECIPE_');
      const isReceipt = input.eventType.startsWith('RECEIPT_');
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
          ...(resourceUuid && isRecipe ? { recipeId: resourceUuid } : {}),
          ...(resourceUuid && isReceipt ? { receiptId: resourceUuid } : {}),
        },
      );
    }
  }
}
