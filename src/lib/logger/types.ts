import type { TelemetryEventInput, TrustedContext } from './events.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type LoggerService = 'api' | 'worker' | 'gemini';

export type LogMeta = Record<string, unknown>;

export type LogContext = Record<string, unknown>;

type LogFn = {
  (message: string | Error, meta?: LogMeta): void;
  (meta: LogMeta, message?: string): void;
};

export interface Logger {
  event(payload: TelemetryEventInput, trusted?: TrustedContext): void;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  child(context: LogContext): Logger;
}

export interface LoggerFactory {
  create(service: LoggerService, context?: LogContext): Logger;
  shutdown(): Promise<void>;
}
