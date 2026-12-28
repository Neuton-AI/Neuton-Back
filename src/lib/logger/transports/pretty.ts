import { type Logger as PinoLogger, pino } from 'pino';
import pinoPretty from 'pino-pretty';
import type { LogLevel } from '../types.js';
import type { Transport, TransportContext } from './index.js';
import { REDACT_CENSOR, REDACT_PATHS, SERIALIZERS } from './shared.js';

export class PrettyTransport implements Transport {
  readonly #pino: PinoLogger;
  readonly #stream: { flush?: () => void };

  constructor(context: TransportContext) {
    const stream = pinoPretty({
      colorize: true,
      translateTime: 'SYS:HH:MM:ss.l',
      ignore: 'pid,hostname',
    });
    const flush: unknown = 'flush' in stream ? stream.flush : undefined;
    this.#stream =
      typeof flush === 'function'
        ? {
            flush: () => {
              Reflect.apply(flush, stream, []);
            },
          }
        : {};
    this.#pino = pino(
      {
        level: 'trace',
        base: {
          service: context.service,
          environment: context.environment,
          version: context.version,
          pid: process.pid,
        },
        formatters: { level: (label) => ({ level: label }) },
        redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR },
        serializers: SERIALIZERS,
      },
      stream,
    );
  }

  write(
    level: LogLevel,
    message: string | undefined,
    meta: Record<string, unknown>,
  ): void {
    this.#pino[level](meta, message);
  }

  flush(): Promise<void> {
    return Promise.resolve().then(() => this.#stream.flush?.());
  }
}
