import { AppError } from './errors.js';


const SOCKET_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

const POSTGRES_CONNECTION_CODES = new Set([
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECTION_ERROR',
]);

const TRANSIENT_SQLSTATE_CODES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '53400',
  '40001',
  '40P01',
]);

const TRANSIENT_MESSAGE =
  /database system is (starting up|shutting down)|connection (refused|terminated|closed)|connect (e| )?timed\s?out|(econnrefused|econnreset|etimedout|ehostunreach|enetunreach|enotfound|econnaborted)|timeout exceeded when trying to connect|could not connect|too many clients/i;

function codeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function getDatabaseErrorCode(error: unknown): string | undefined {
  let candidate = error;
  for (let depth = 0; candidate && depth < 5; depth += 1) {
    const code = codeOf(candidate);
    if (code) return code;
    candidate = (candidate as { cause?: unknown }).cause;
  }
  return undefined;
}

export function isSqlState(code: string | undefined): code is string {
  return code !== undefined && /^(?=.*[0-9])[A-Z0-9]{5}$/.test(code);
}

const SAFE_PG_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/;

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PG_IDENTIFIER.test(value) ? value : undefined;
}

export type SafeErrorDiagnostics = {
  errorType: string;
  sqlState?: string;
  databaseErrorCode?: string;
  pgTable?: string;
  pgColumn?: string;
  pgConstraint?: string;
  pgRoutine?: string;
  stackFrames?: string[];
};

export function getSafeErrorDiagnostics(error: unknown): SafeErrorDiagnostics {
  let sqlState: string | undefined;
  let databaseErrorCode: string | undefined;
  let pgTable: string | undefined;
  let pgColumn: string | undefined;
  let pgConstraint: string | undefined;
  let pgRoutine: string | undefined;

  let candidate: unknown = error;
  for (let depth = 0; candidate && depth < 5; depth += 1) {
    if (typeof candidate === 'object') {
      const record = candidate as Record<string, unknown>;
      const code = codeOf(record);
      if (code) {
        if (!sqlState && isSqlState(code)) sqlState = code;
        if (
          !databaseErrorCode &&
          (SOCKET_ERROR_CODES.has(code) || POSTGRES_CONNECTION_CODES.has(code) || isSqlState(code))
        ) {
          databaseErrorCode = code;
        }
      }
      pgTable ??= safeIdentifier(record.table_name);
      pgColumn ??= safeIdentifier(record.column_name);
      pgConstraint ??= safeIdentifier(record.constraint_name);
      pgRoutine ??= safeIdentifier(record.routine);
      candidate = record.cause;
    } else {
      break;
    }
  }

  const stackFrames =
    error instanceof Error
      ? error.stack?.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 20)
      : undefined;

  return {
    errorType: error instanceof Error ? error.constructor.name : typeof error,
    ...(sqlState && { sqlState }),
    ...(databaseErrorCode && { databaseErrorCode }),
    ...(pgTable && { pgTable }),
    ...(pgColumn && { pgColumn }),
    ...(pgConstraint && { pgConstraint }),
    ...(pgRoutine && { pgRoutine }),
    ...(stackFrames?.length ? { stackFrames } : {}),
  };
}

function messageOf(value: unknown): string | undefined {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  return undefined;
}

export function isTransientDatabaseError(error: unknown): boolean {
  let candidate: unknown = error;
  for (let depth = 0; candidate && depth < 5; depth += 1) {
    const code = codeOf(candidate);
    if (code) {
      const upper = code.toUpperCase();
      if (
        SOCKET_ERROR_CODES.has(upper) ||
        POSTGRES_CONNECTION_CODES.has(upper) ||
        TRANSIENT_SQLSTATE_CODES.has(upper)
      ) {
        return true;
      }
    }

    const message = messageOf(candidate);
    if (message && TRANSIENT_MESSAGE.test(message)) return true;

    candidate = (candidate as { cause?: unknown }).cause;
  }
  return false;
}

export const RETRY_AFTER_SECONDS = 5;

export const SERVICE_UNAVAILABLE_CODE = 'SERVICE_UNAVAILABLE';

export const SERVICE_UNAVAILABLE_MESSAGE =
  'Service temporarily unavailable, please retry shortly';

export class SessionStoreUnavailableError extends AppError {
  readonly databaseErrorCode: string | undefined;

  constructor(error: unknown, readonly sessionStoreDurationMs: number) {
    super(503, SERVICE_UNAVAILABLE_CODE, 'Session store unavailable');
    const code = getDatabaseErrorCode(error);
    this.databaseErrorCode = code && (SOCKET_ERROR_CODES.has(code) || POSTGRES_CONNECTION_CODES.has(code) || isSqlState(code))
      ? code
      : undefined;
  }
}
