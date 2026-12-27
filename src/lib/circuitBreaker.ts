import { env } from '../env.js';

export type CircuitState = 'closed' | 'open' | 'half-open';

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failureCount = 0;
  private lastFailureTime = 0;
  private readonly threshold: number;
  private readonly resetTimeoutMs: number;

  constructor(
    threshold = env.CIRCUIT_BREAKER_THRESHOLD,
    resetTimeoutMs = env.CIRCUIT_BREAKER_RESET_MS,
  ) {
    this.threshold = threshold;
    this.resetTimeoutMs = resetTimeoutMs;
  }

  getState(): CircuitState {
    this.maybeTransitionFromOpen();
    return this.state;
  }

  canExecute(): boolean {
    return this.getState() !== 'open';
  }

  recordSuccess(): void {
    if (this.state === 'half-open') {
      this.state = 'closed';
      this.failureCount = 0;
    } else if (this.state === 'closed') {
      this.failureCount = 0;
    }
  }

  recordFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();

    if (this.state === 'half-open') {
      this.state = 'open';
    } else if (this.state === 'closed' && this.failureCount >= this.threshold) {
      this.state = 'open';
    }
  }

  forceOpen(): void {
    this.state = 'open';
    this.lastFailureTime = Date.now();
  }

  forceClosed(): void {
    this.state = 'closed';
    this.failureCount = 0;
  }

  private maybeTransitionFromOpen(): void {
    if (
      this.state === 'open' &&
      Date.now() - this.lastFailureTime >= this.resetTimeoutMs
    ) {
      this.state = 'half-open';
    }
  }

  getStatus(): {
    state: CircuitState;
    failureCount: number;
    threshold: number;
  } {
    return {
      state: this.getState(),
      failureCount: this.failureCount,
      threshold: this.threshold,
    };
  }
}

export const geminiCircuitBreaker = new CircuitBreaker();

export class CircuitOpenError extends Error {
  public readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super(`Circuit breaker open, retry after ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
    this.retryAfterMs = retryAfterMs;
  }
}
