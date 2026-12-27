import { Injectable } from '@nestjs/common';
import type { ActorContext } from '../modules/identity/contracts.js';
import { type AuditInput, recordAudit } from './audit.js';

@Injectable()
export class DomainAudit {
  async record(actor: ActorContext, input: AuditInput): Promise<void> {
    try {
      await recordAudit(input);
    } catch {
      actor.log.error(
        {
          event: 'catalog_audit_failed',
          eventType: input.eventType,
          resourceId: input.resourceId,
        },
        'audit write failed',
      );
    }
  }
}
