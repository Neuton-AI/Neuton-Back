import { z } from 'zod';

export type PaddleEnvironment = 'sandbox' | 'live';

const apiHosts = {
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

export function paddleRequest(
  environment: PaddleEnvironment,
  key: string,
  timeoutMs = 7000,
) {
  return async (
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<unknown> => {
    const response = await fetch(new URL(path, apiHosts[environment]), {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Paddle-Version': '1',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const raw: unknown = await response.json().catch(() => null);
      const parsed = paddleErrorBodySchema.safeParse(raw);
      throw new PaddleHttpError(
        response.status,
        parsed.success ? parsed.data.error?.code : undefined,
      );
    }
    return response.json();
  };
}
