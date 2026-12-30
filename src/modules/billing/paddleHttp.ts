import { z } from 'zod';
import { observeDependencyCall } from '../../telemetry/dependency.js';

export type PaddleEnvironment = 'sandbox' | 'live';
export type PaddleBillingOperation =
  | 'billing.reconcile'
  | 'billing.checkout'
  | 'billing.portal'
  | 'billing.read'
  | 'billing.upgrade'
  | 'billing.downgrade'
  | 'billing.preview';

export type PaddleRequestOptions = {
  operation?: PaddleBillingOperation;
  attempt?: number;
};

const apiHosts: Record<PaddleEnvironment, string> = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};

const paddleErrorBodySchema = z.object({
  error: z
    .object({
      code: z.string().regex(/^[a-z0-9_]{1,100}$/),
    })
    .optional(),
});

export class PaddleHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code?: string) {
    super(`Paddle request failed with HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

export function paddleBillingMode(
  environment: PaddleEnvironment,
): PaddleEnvironment {
  return environment === 'live' ? 'live' : 'sandbox';
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    record[key] = entry;
  }
  return record;
}

function isDowngradeBody(body: unknown): boolean {
  const record = readRecord(body);
  if (!record) return false;
  if (record.proration_billing_mode === 'do_not_bill') return true;
  const customData = readRecord(record.custom_data);
  return customData !== undefined && 'neuton_downgrade' in customData;
}

export function billingOperationForRequest(
  url: URL,
  method: string,
  body?: unknown,
): PaddleBillingOperation {
  const path = url.pathname;
  const normalizedMethod = method.toUpperCase();
  if (path.endsWith('/portal-sessions')) return 'billing.portal';
  if (path.startsWith('/customers')) return 'billing.checkout';
  if (path.endsWith('/preview') && normalizedMethod === 'PATCH') {
    return 'billing.preview';
  }
  if (path.startsWith('/subscriptions/')) {
    if (path.endsWith('/cancel')) return 'billing.reconcile';
    if (normalizedMethod === 'PATCH') {
      return isDowngradeBody(body) ? 'billing.downgrade' : 'billing.upgrade';
    }
    return 'billing.read';
  }
  if (path === '/adjustments') return 'billing.reconcile';
  if (path === '/transactions') {
    if (normalizedMethod === 'GET') {
      const origin = url.searchParams.get('origin');
      return origin === 'subscription_update' ||
        origin === 'subscription_recurring'
        ? 'billing.reconcile'
        : 'billing.checkout';
    }
    return 'billing.checkout';
  }
  if (path.startsWith('/transactions/')) {
    return normalizedMethod === 'GET' ? 'billing.read' : 'billing.checkout';
  }
  return 'billing.reconcile';
}

function boundedAttempt(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 1;
}

export function paddleRequest(
  environment: PaddleEnvironment,
  key: string,
  timeoutMs = 7000,
) {
  const mode = paddleBillingMode(environment);
  return async (
    path: string,
    method = 'GET',
    body?: unknown,
    options: PaddleRequestOptions = {},
  ): Promise<unknown> => {
    const url = new URL(path, apiHosts[mode]);
    const operation =
      options.operation ?? billingOperationForRequest(url, method, body);
    return observeDependencyCall(
      {
        dependency: 'subscription_billing',
        provider: 'paddle',
        operation,
        attempt: boundedAttempt(options.attempt),
        technology: 'http',
      },
      async (recordMetadata) => {
        const response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${key}`,
            'Paddle-Version': '1',
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const raw: unknown = await response.json().catch(() => null);
          const parsed = paddleErrorBodySchema.safeParse(raw);
          if (response.status === 404) {
            recordMetadata({
              outcome: 'rejected',
              reason: 'resource_not_found',
              retryable: false,
            });
          } else if (response.status === 409) {
            recordMetadata({
              outcome: 'rejected',
              reason: 'conflict',
              retryable: false,
            });
          }
          throw new PaddleHttpError(
            response.status,
            parsed.success ? parsed.data.error?.code : undefined,
          );
        }
        return response.json();
      },
    );
  };
}
