export type PaddleEnvironment = 'sandbox' | 'live';

const apiHosts = {
  sandbox: 'https://sandbox-api.paddle.com',
  live: 'https://api.paddle.com',
};

export class PaddleHttpError extends Error {
  constructor(readonly status: number) {
    super(`Paddle request failed with HTTP ${status}`);
  }
}

export function paddleRequest(environment: PaddleEnvironment, key: string) {
  return async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
    const response = await fetch(new URL(path, apiHosts[environment]), {
      method,
      headers: {
        Authorization: `Bearer ${key}`, 'Paddle-Version': '1',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw new PaddleHttpError(response.status);
    return response.json();
  };
}
