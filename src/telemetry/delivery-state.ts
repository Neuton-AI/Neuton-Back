import { AsyncLocalStorage } from 'node:async_hooks';
import { type DiagLogger, DiagLogLevel, diag } from '@opentelemetry/api';
import { setGlobalErrorHandler } from '@opentelemetry/core';

export const TELEMETRY_SIGNALS = ['logs', 'traces', 'metrics'] as const;

export type TelemetrySignal = (typeof TELEMETRY_SIGNALS)[number];
export type SignalDeliveryStatus = 'disabled' | 'healthy' | 'outage';
export type DeliveryFailureReason =
  'timeout' | 'rejected' | 'network' | 'invalid_config' | 'error';

export type RecoveryProbeFn = (signal: AbortSignal) => Promise<boolean>;

export interface SignalDeliveryPolicy {
  readonly enabled: boolean;
  readonly failureConfirmationThreshold: number;
  readonly probeIntervalMs: number;
  readonly probeTimeoutMs: number;
}

export interface SignalDeliverySnapshot {
  readonly signal: TelemetrySignal;
  readonly status: SignalDeliveryStatus;
  readonly exportedBatches: number;
  readonly exportedItems: number;
  readonly failedExports: number;
  readonly timedOutExports: number;
  readonly droppedQueueFull: number;
  readonly droppedOutage: number;
  readonly droppedExportFailure: number;
  readonly droppedTotal: number;
  readonly suppressedStdoutLogs: number;
  readonly consecutiveFailures: number;
  readonly outageTransitions: number;
  readonly recoveryTransitions: number;
  readonly probeAttempts: number;
  readonly probeSuccesses: number;
  readonly probeFailures: number;
  readonly lastFailureReason?: DeliveryFailureReason;
  readonly lastTransitionAtMs?: number;
}

export interface TelemetryDeliverySnapshot {
  readonly logs: SignalDeliverySnapshot;
  readonly traces: SignalDeliverySnapshot;
  readonly metrics: SignalDeliverySnapshot;
  readonly applicationLoggingSilenced: boolean;
  readonly suppressedDiagnostics: number;
}

export interface TelemetryDeliveryPolicySet {
  readonly logs: SignalDeliveryPolicy;
  readonly traces: SignalDeliveryPolicy;
  readonly metrics: SignalDeliveryPolicy;
}

export const DEFAULT_SIGNAL_DELIVERY_POLICY: Omit<
  SignalDeliveryPolicy,
  'enabled'
> = {
  failureConfirmationThreshold: 3,
  probeIntervalMs: 30_000,
  probeTimeoutMs: 2_000,
};

const exportGuardStorage = new AsyncLocalStorage<boolean>();

export function isInsideTelemetryExport(): boolean {
  return exportGuardStorage.getStore() === true;
}

export function runInsideExportGuard<T>(fn: () => T): T {
  return exportGuardStorage.run(true, fn);
}

function defaultStdoutSink(chunk: string): void {
  process.stdout.write(chunk);
}

export class SignalDeliveryController {
  readonly #signal: TelemetrySignal;
  readonly #failureConfirmationThreshold: number;
  readonly #probeIntervalMs: number;
  readonly #probeTimeoutMs: number;
  #status: SignalDeliveryStatus;
  #exportedBatches = 0;
  #exportedItems = 0;
  #failedExports = 0;
  #timedOutExports = 0;
  #droppedQueueFull = 0;
  #droppedOutage = 0;
  #droppedExportFailure = 0;
  #suppressedStdoutLogs = 0;
  #consecutiveFailures = 0;
  #outageTransitions = 0;
  #recoveryTransitions = 0;
  #probeAttempts = 0;
  #probeSuccesses = 0;
  #probeFailures = 0;
  #lastFailureReason: DeliveryFailureReason | undefined;
  #lastTransitionAtMs: number | undefined;
  #probeFn: RecoveryProbeFn | undefined;
  #probeTimer: NodeJS.Timeout | undefined;
  #probeAbortController: AbortController | undefined;
  #probePromise: Promise<boolean> | undefined;
  #disposed = false;
  readonly #outageListeners = new Set<() => void>();
  readonly #recoveryListeners = new Set<() => void>();

  constructor(signal: TelemetrySignal, policy: SignalDeliveryPolicy) {
    this.#signal = signal;
    this.#status = policy.enabled ? 'healthy' : 'disabled';
    this.#failureConfirmationThreshold = Math.max(
      1,
      Math.trunc(policy.failureConfirmationThreshold),
    );
    this.#probeIntervalMs = Math.max(25, Math.trunc(policy.probeIntervalMs));
    this.#probeTimeoutMs = Math.max(50, Math.trunc(policy.probeTimeoutMs));
  }

  get signal(): TelemetrySignal {
    return this.#signal;
  }

  get status(): SignalDeliveryStatus {
    return this.#status;
  }

  isEnabled(): boolean {
    return this.#status !== 'disabled';
  }

  isHealthy(): boolean {
    return this.#status === 'healthy';
  }

  isOutage(): boolean {
    return this.#status === 'outage';
  }

  setProbe(probeFn: RecoveryProbeFn | undefined): void {
    this.#probeFn = probeFn;
    if (this.#status === 'outage' && probeFn && !this.#disposed) {
      this.#scheduleNextProbe();
    }
  }

  onOutageConfirmed(listener: () => void): () => void {
    this.#outageListeners.add(listener);
    return () => {
      this.#outageListeners.delete(listener);
    };
  }

  onRecoveryConfirmed(listener: () => void): () => void {
    this.#recoveryListeners.add(listener);
    return () => {
      this.#recoveryListeners.delete(listener);
    };
  }

  recordSuccess(itemCount: number): void {
    if (this.#status !== 'healthy') return;
    this.#exportedBatches += 1;
    if (itemCount > 0) {
      this.#exportedItems += itemCount;
    }
    this.#consecutiveFailures = 0;
  }

  recordFailure(reason: DeliveryFailureReason, failedItemCount = 0): void {
    if (this.#status === 'disabled') return;
    this.#failedExports += 1;
    if (reason === 'timeout') {
      this.#timedOutExports += 1;
    }
    this.recordDroppedExportFailure(failedItemCount);
    this.#lastFailureReason = reason;
    if (this.#status !== 'healthy') return;
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#failureConfirmationThreshold) {
      this.#enterOutage();
    }
  }

  recordDroppedQueueFull(count = 1): void {
    if (count > 0) {
      this.#droppedQueueFull += count;
    }
  }

  recordDroppedOutage(count = 1): void {
    if (count > 0) {
      this.#droppedOutage += count;
    }
  }

  recordDroppedExportFailure(count: number): void {
    if (count > 0) {
      this.#droppedExportFailure += count;
    }
  }

  recordSuppressedStdoutLog(count = 1): void {
    if (count > 0) {
      this.#suppressedStdoutLogs += count;
    }
  }

  async probeNow(): Promise<boolean> {
    if (this.#status !== 'outage') {
      return this.#status === 'healthy';
    }
    if (this.#disposed || !this.#probeFn) {
      return false;
    }
    if (this.#probePromise) {
      return this.#probePromise;
    }
    this.#clearProbeTimer();
    const promise = this.#executeProbe().finally(() => {
      if (this.#probePromise === promise) {
        this.#probePromise = undefined;
      }
    });
    this.#probePromise = promise;
    return promise;
  }

  snapshot(): SignalDeliverySnapshot {
    const droppedTotal =
      this.#droppedQueueFull + this.#droppedOutage + this.#droppedExportFailure;
    return {
      signal: this.#signal,
      status: this.#status,
      exportedBatches: this.#exportedBatches,
      exportedItems: this.#exportedItems,
      failedExports: this.#failedExports,
      timedOutExports: this.#timedOutExports,
      droppedQueueFull: this.#droppedQueueFull,
      droppedOutage: this.#droppedOutage,
      droppedExportFailure: this.#droppedExportFailure,
      droppedTotal,
      suppressedStdoutLogs: this.#suppressedStdoutLogs,
      consecutiveFailures: this.#consecutiveFailures,
      outageTransitions: this.#outageTransitions,
      recoveryTransitions: this.#recoveryTransitions,
      probeAttempts: this.#probeAttempts,
      probeSuccesses: this.#probeSuccesses,
      probeFailures: this.#probeFailures,
      ...(this.#lastFailureReason
        ? { lastFailureReason: this.#lastFailureReason }
        : {}),
      ...(this.#lastTransitionAtMs !== undefined
        ? { lastTransitionAtMs: this.#lastTransitionAtMs }
        : {}),
    };
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearProbeTimer();
    this.#probeAbortController?.abort();
    this.#probeAbortController = undefined;
    this.#outageListeners.clear();
    this.#recoveryListeners.clear();
  }

  #enterOutage(): void {
    this.#status = 'outage';
    this.#outageTransitions += 1;
    this.#lastTransitionAtMs = Date.now();
    for (const listener of this.#outageListeners) {
      listener();
    }
    this.#scheduleNextProbe();
  }

  #enterHealthy(): void {
    this.#clearProbeTimer();
    this.#status = 'healthy';
    this.#consecutiveFailures = 0;
    this.#recoveryTransitions += 1;
    this.#lastTransitionAtMs = Date.now();
    for (const listener of this.#recoveryListeners) {
      listener();
    }
  }

  #clearProbeTimer(): void {
    if (!this.#probeTimer) return;
    clearTimeout(this.#probeTimer);
    this.#probeTimer = undefined;
  }

  #scheduleNextProbe(): void {
    this.#clearProbeTimer();
    if (this.#disposed || this.#status !== 'outage' || !this.#probeFn) {
      return;
    }
    this.#probeTimer = setTimeout(() => {
      this.#probeTimer = undefined;
      this.probeNow().catch(() => {
        return;
      });
    }, this.#probeIntervalMs);
    this.#probeTimer.unref();
  }

  async #executeProbe(): Promise<boolean> {
    const probeFn = this.#probeFn;
    if (!probeFn || !this.#canProbe()) {
      return false;
    }
    this.#probeAttempts += 1;
    const abortController = new AbortController();
    this.#probeAbortController = abortController;
    const succeeded = await this.#runBoundedProbe(probeFn, abortController);
    if (this.#probeAbortController === abortController) {
      this.#probeAbortController = undefined;
    }
    if (succeeded && this.#canProbe()) {
      this.#probeSuccesses += 1;
      this.#enterHealthy();
      return true;
    }
    this.#probeFailures += 1;
    this.#scheduleNextProbe();
    return false;
  }

  #canProbe(): boolean {
    return !this.#disposed && this.isOutage();
  }

  #runBoundedProbe(
    probeFn: RecoveryProbeFn,
    abortController: AbortController,
  ): Promise<boolean> {
    return new Promise<boolean>((resolveProbe) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        abortController.signal.removeEventListener('abort', onAbort);
        resolveProbe(ok);
      };
      const onAbort = () => {
        finish(false);
      };
      const timeoutHandle = setTimeout(() => {
        abortController.abort();
      }, this.#probeTimeoutMs);
      timeoutHandle.unref();
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      let probeCall: Promise<boolean>;
      try {
        probeCall = runInsideExportGuard(() => probeFn(abortController.signal));
      } catch {
        finish(false);
        return;
      }

      probeCall.then(
        (ok) => {
          finish(ok);
        },
        () => {
          finish(false);
        },
      );
    });
  }
}

export class TelemetryDeliveryRegistry {
  readonly logs: SignalDeliveryController;
  readonly traces: SignalDeliveryController;
  readonly metrics: SignalDeliveryController;
  #suppressedDiagnostics = 0;

  constructor(policies: TelemetryDeliveryPolicySet) {
    this.logs = new SignalDeliveryController('logs', policies.logs);
    this.traces = new SignalDeliveryController('traces', policies.traces);
    this.metrics = new SignalDeliveryController('metrics', policies.metrics);
  }

  controllerFor(signal: TelemetrySignal): SignalDeliveryController {
    switch (signal) {
      case 'logs':
        return this.logs;
      case 'traces':
        return this.traces;
      case 'metrics':
        return this.metrics;
    }
  }

  isApplicationLoggingSilenced(): boolean {
    return this.logs.isOutage();
  }

  shouldEmitApplicationLog(): boolean {
    return !this.logs.isOutage() && !isInsideTelemetryExport();
  }

  shouldEmitStdoutLog(): boolean {
    return !this.logs.isOutage() && !isInsideTelemetryExport();
  }

  writeApplicationStdout(
    line: string,
    sink: (chunk: string) => void = defaultStdoutSink,
  ): boolean {
    if (!this.shouldEmitStdoutLog()) {
      if (this.logs.isOutage()) {
        this.logs.recordSuppressedStdoutLog(1);
      } else {
        this.recordSuppressedDiagnostic(1);
      }
      return false;
    }
    try {
      sink(line);
      return true;
    } catch {
      this.recordSuppressedDiagnostic(1);
      return false;
    }
  }

  recordSuppressedDiagnostic(count = 1): void {
    if (count > 0) {
      this.#suppressedDiagnostics += count;
    }
  }

  get suppressedDiagnostics(): number {
    return this.#suppressedDiagnostics;
  }

  snapshot(): TelemetryDeliverySnapshot {
    return {
      logs: this.logs.snapshot(),
      traces: this.traces.snapshot(),
      metrics: this.metrics.snapshot(),
      applicationLoggingSilenced: this.isApplicationLoggingSilenced(),
      suppressedDiagnostics: this.#suppressedDiagnostics,
    };
  }

  dispose(): void {
    this.logs.dispose();
    this.traces.dispose();
    this.metrics.dispose();
  }
}

export function installSilentOtelDiagnostics(
  registry: TelemetryDeliveryRegistry,
): void {
  const suppress = () => {
    registry.recordSuppressedDiagnostic(1);
  };
  const silentLogger: DiagLogger = {
    error: suppress,
    warn: suppress,
    info: suppress,
    debug: suppress,
    verbose: suppress,
  };
  diag.setLogger(silentLogger, {
    logLevel: DiagLogLevel.ERROR,
    suppressOverrideMessage: true,
  });
  setGlobalErrorHandler(() => {
    registry.recordSuppressedDiagnostic(1);
  });
}
