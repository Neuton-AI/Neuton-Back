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

function readProp(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return key in value ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
}

function codeOf(value: unknown): string | undefined {
  const code = readProp(value, 'code');
  return typeof code === 'string' ? code : undefined;
}

export function getDatabaseErrorCode(error: unknown): string | undefined {
  let candidate = error;
  for (let depth = 0; candidate && depth < 5; depth += 1) {
    const code = codeOf(candidate);
    if (code) return code;
    candidate = readProp(candidate, 'cause');
  }
  return undefined;
}

export function isSqlState(code: string | undefined): boolean {
  return code !== undefined && /^(?=.*[0-9])[A-Z0-9]{5}$/.test(code);
}

export function getSafeDatabaseErrorCode(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  if (SOCKET_ERROR_CODES.has(code) || POSTGRES_CONNECTION_CODES.has(code)) {
    return code;
  }
  return isSqlState(code) ? code : undefined;
}

function messageOf(value: unknown): string | undefined {
  try {
    if (value instanceof Error) {
      const message = readProp(value, 'message');
      return typeof message === 'string' ? message : undefined;
    }
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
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

    candidate = readProp(candidate, 'cause');
  }
  return false;
}

export const RETRY_AFTER_SECONDS = 5;

export const SERVICE_UNAVAILABLE_CODE = 'SERVICE_UNAVAILABLE';

export const SERVICE_UNAVAILABLE_MESSAGE =
  'Service temporarily unavailable, please retry shortly';

export class SessionStoreUnavailableError extends AppError {
  readonly databaseErrorCode: string | undefined;
  readonly sessionStoreDurationMs: number;

  constructor(error: unknown, sessionStoreDurationMs: number) {
    super(
      503,
      SERVICE_UNAVAILABLE_CODE,
      'Session store unavailable',
      undefined,
      {
        cause: error,
      },
    );
    this.sessionStoreDurationMs = sessionStoreDurationMs;
    this.databaseErrorCode = getSafeDatabaseErrorCode(
      getDatabaseErrorCode(error),
    );
  }
}
