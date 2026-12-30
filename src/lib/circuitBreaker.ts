import { env } from '../env.js';
import {
  type CircuitTransitionEvent,
  type DependencyCapability,
  type DependencyProvider,
  type DependencyReason,
  recordCircuitTransition,
} from '../telemetry/dependency.js';
import type { Logger } from './logger/types.js';

type CircuitState = 'closed' | 'open' | 'half-open';

function eventState(state: CircuitState): CircuitTransitionEvent['fromState'] {
  return state === 'half-open' ? 'half_open' : state;
}

export interface CircuitBreakerIdentity {
  dependency: DependencyCapability;
  provider: DependencyProvider;
  operation: string;
  logger?: Logger;
}

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failureCount = 0;
  private lastFailureTime = 0;
  private readonly threshold: number;
  private readonly resetTimeoutMs: number;
  private readonly identity: CircuitBreakerIdentity;

  constructor(
    threshold = env.CIRCUIT_BREAKER_THRESHOLD,
    resetTimeoutMs = env.CIRCUIT_BREAKER_RESET_MS,
    identity: CircuitBreakerIdentity = {
      dependency: 'document_extraction',
      provider: 'google',
      operation: 'document.extract',
    },
  ) {
    this.threshold = threshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.identity = identity;
  }

  private transition(to: CircuitState, reason: DependencyReason): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    recordCircuitTransition({
      ...this.identity,
      fromState: eventState(from),
      toState: eventState(to),
      reason,
    });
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
      this.failureCount = 0;
      this.transition('closed', 'probe_succeeded');
    } else if (this.state === 'closed') {
      this.failureCount = 0;
    }
  }

  recordFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();

    if (this.state === 'half-open') {
      this.transition('open', 'probe_failed');
    } else if (this.state === 'closed' && this.failureCount >= this.threshold) {
      this.transition('open', 'threshold_reached');
    }
  }

  forceOpen(): void {
    this.lastFailureTime = Date.now();
    this.transition('open', 'dependency_unavailable');
  }

  forceClosed(): void {
    this.failureCount = 0;
    this.transition('closed', 'none');
  }

  private maybeTransitionFromOpen(): void {
    if (
      this.state === 'open' &&
      Date.now() - this.lastFailureTime >= this.resetTimeoutMs
    ) {
      this.transition('half-open', 'timeout');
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
