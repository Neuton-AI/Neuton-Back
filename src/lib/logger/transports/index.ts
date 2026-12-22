import type { LogLevel, LoggerService } from '../types.js';
import { LokiTransport } from './loki.js';
import { MultiTransport } from './multi.js';
import { PrettyTransport } from './pretty.js';

export interface TransportContext {
  service: LoggerService;
  environment: string;
  version: string;
}

export interface Transport {
  write(level: LogLevel, message: string | undefined, meta: Record<string, unknown>): void;
  flush?(): Promise<void>;
}

export type TransportKind = 'loki' | 'pretty';

export function createTransport(kind: TransportKind, context: TransportContext): Transport {
  switch (kind) {
    case 'loki':
      return new LokiTransport(context);
    case 'pretty':
      return new PrettyTransport(context);
  }
}

export function createTransports(
  kinds: readonly TransportKind[],
  context: TransportContext,
): Transport {
  const transports = kinds.map((kind) => createTransport(kind, context));
  return transports.length === 1
    ? transports[0]!
    : new MultiTransport(transports);
}
