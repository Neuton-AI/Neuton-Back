export type PaddleEnvironment = 'sandbox' | 'live';

const apiHosts = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};

export class PaddleHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Paddle request failed with HTTP ${status}`);
  }
}

export function paddleRequest(environment: PaddleEnvironment, key: string, timeoutMs = 7000) {
  return async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
    const response = await fetch(new URL(path, apiHosts[environment]), {
      method,
      headers: {
        Authorization: `Bearer ${key}`, 'Paddle-Version': '1',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
      const code = body?.error?.code;
      throw new PaddleHttpError(response.status, typeof code === 'string' && /^[a-z0-9_]{1,100}$/.test(code) ? code : undefined);
    }
    return response.json();
  };
}
