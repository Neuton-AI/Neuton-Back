import type { LogLevel } from '../types.js';
import type { Transport } from './index.js';

/**
 * Fans every line out to several transports so one sink failing never drops
 * the line from the others. The first failure is re-thrown after all sinks
 * were attempted, so the facade still reports it.
 */
export class MultiTransport implements Transport {
  constructor(private readonly transports: Transport[]) {}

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
      this.transports.map((transport) => transport.flush?.()),
    );
  }
}
