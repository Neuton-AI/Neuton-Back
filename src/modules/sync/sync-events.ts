/** Application events contain no database/provider types or document payloads. */
export type SyncEvent = 'document-change' | 'access-change' | 'reconcile' | 'unavailable' | 'removed';
export const invitationEventChannel = 'neuton_invitation_changes';
export const membershipEventChannel = 'neuton_membership_changes';

export function membershipEventScope(shopId: string, userId: string) {
  return `${shopId}:${userId}`;
}

export function invitationEventScope(userId: string) {
  return `invitations:${userId}`;
}
export abstract class SyncEventSource {
  abstract ready(): Promise<void>;
  abstract close(): Promise<void>;
}

export class SyncEvents {
  private readonly subscriptions = new Map<string, Set<(event: SyncEvent) => void>>();
  subscribe(scope: string, receive: (event: SyncEvent) => void) {
    const listeners = this.subscriptions.get(scope) ?? new Set();
    this.subscriptions.set(scope, listeners);
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
      if (!listeners.size) this.subscriptions.delete(scope);
    };
  }
  changed(scope: string, event: 'document-change' | 'access-change' = 'document-change') {
    for (const receive of this.subscriptions.get(scope) ?? [])
      receive(event);
  }
  recovered() {
    for (const listeners of this.subscriptions.values())
      for (const receive of listeners) receive('reconcile');
  }
  unavailable() {
    for (const listeners of [...this.subscriptions.values()])
      for (const receive of [...listeners]) receive('unavailable');
  }
  removed(shop: string) {
    for (const receive of [...(this.subscriptions.get(shop) ?? [])]) receive('removed');
  }
}
