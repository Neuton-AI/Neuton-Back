import type { LogLevel } from '../types.js';
import type { Transport } from './index.js';

export class MultiTransport implements Transport {
  private readonly transports: Transport[];

  constructor(transports: Transport[]) {
    this.transports = transports;
  }

  write(
    level: LogLevel,
    message: string | undefined,
    meta: Record<string, unknown>,
  ): void {
    let failure: unknown;
    let failed = false;
    for (const transport of this.transports) {
      try {
        transport.write(level, message, meta);
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
        }
      }
    }
    if (failed) throw failure;
  }

  async flush(): Promise<void> {
    await Promise.allSettled(
      this.transports.map((transport) => Promise.resolve(transport.flush?.())),
    );
  }
}
