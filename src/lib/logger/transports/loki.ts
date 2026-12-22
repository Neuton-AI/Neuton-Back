import { pino, transport, type Logger as PinoLogger } from 'pino';
import type { LokiLogLevel } from 'pino-loki';
import { env } from '../../../env.js';
import type { LogLevel } from '../types.js';
import type { Transport, TransportContext } from './index.js';
import { REDACT_CENSOR, REDACT_PATHS, SERIALIZERS } from './shared.js';

const STRING_LEVEL_MAP = {
  debug: 'debug',
  info: 'info',
  warn: 'warning',
  error: 'error',
  fatal: 'critical',
} as unknown as Record<number, LokiLogLevel>;

interface TransportStream {
  write(chunk: string): boolean;
  end(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  readonly destroyed?: boolean;
}

export class LokiTransport implements Transport {
  readonly #pino: PinoLogger;
  readonly #stream: TransportStream;
  #ending = false;

  constructor(context: TransportContext) {
    const pushUrl = new URL(env.GRAFANA_LOG_URL);
    const { GRAFANA_LOKI_USER: username, GRAFANA_LOKI_TOKEN: token } = env;
    const stream: TransportStream = transport({
      target: 'pino-loki',
      options: {
        host: pushUrl.origin,
        endpoint: `${pushUrl.pathname}${pushUrl.search}`,
        labels: { service: context.service, environment: context.environment },
        basicAuth: username && token ? { username, password: token } : undefined,
        headers: !username && token ? { Authorization: `Bearer ${token}` } : undefined,
        levelMap: STRING_LEVEL_MAP,
        batching: { interval: 5, maxBufferSize: 10_000 },
        structuredMetaKey: false,
        silenceErrors: false,
      },
    });
    stream.on('error', (error) => {
      if (!this.#ending) console.error(`[logger] loki transport error: ${error.message}`);
    });
    this.#stream = stream;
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

  write(level: LogLevel, message: string | undefined, meta: Record<string, unknown>): void {
    this.#pino[level](meta, message);
  }

  async flush(): Promise<void> {
    if (this.#stream.destroyed) return;
    this.#ending = true;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 15_000);
      timer.unref();
      this.#stream.once('close', done);
      this.#stream.once('error', done);
      this.#stream.end();
    });
  }
}
