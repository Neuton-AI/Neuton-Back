import type { LogLevel } from '../types.js';

export interface Transport {
  write(
    level: LogLevel,
    message: string | undefined,
    meta: Record<string, unknown>,
  ): void;
  flush?(): Promise<void>;
}
