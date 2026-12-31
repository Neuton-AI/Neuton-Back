import { Injectable } from '@nestjs/common';
import { type AuditInput, recordAudit } from '../../lib/audit.js';
import { getSafeErrorDiagnostics } from '../../lib/logger/diagnostics.js';
import type { ActorContext } from '../identity/contracts.js';

const auditOperations = {
  ORDER_CREATED: 'order.create',
  ORDER_UPDATED: 'order.edit',
  ORDER_DELIVERED: 'order.deliver',
} as const;
type OrderAuditInput = Omit<AuditInput, 'eventType'> & {
  eventType: keyof typeof auditOperations;
};

@Injectable()
export class OrdersAudit {
  async record(actor: ActorContext, input: OrderAuditInput): Promise<void> {
    try {
      await recordAudit(input);
    } catch (error) {
      const operation = auditOperations[input.eventType];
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
        },
      );
    }
  }
}
