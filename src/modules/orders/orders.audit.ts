import { Injectable } from '@nestjs/common';
import { type AuditInput, recordAudit } from '../../lib/audit.js';
import type { ActorContext } from '../identity/contracts.js';
@Injectable()
export class OrdersAudit {
  async record(actor: ActorContext, input: AuditInput): Promise<void> {
    try {
      await recordAudit(input);
    } catch {
      actor.log.error(
        {
          event: 'order_audit_failed',
          eventType: input.eventType,
          resourceId: input.resourceId,
        },
        'audit write failed',
      );
    }
  }
}
