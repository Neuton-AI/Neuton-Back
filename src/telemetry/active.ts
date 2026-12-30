import type { TelemetryHandle } from './bootstrap.js';
import type { TelemetryDeliveryRegistry } from './delivery-state.js';

export function getTelemetryState(): TelemetryHandle | undefined {
  return globalThis.__neutonTelemetryState?.handle;
}

export function getTelemetryDeliveryState():
  | TelemetryDeliveryRegistry
  | undefined {
  return globalThis.__neutonTelemetryState?.handle.delivery;
}

export function isApplicationLoggingSilenced(): boolean {
  return (
    globalThis.__neutonTelemetryState?.handle.delivery.isApplicationLoggingSilenced() ??
    false
  );
}
