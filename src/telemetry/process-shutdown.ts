import { loggerFactory } from '../lib/logger/index.js';
import type { Logger } from '../lib/logger/types.js';
import { shutdownTelemetry } from './bootstrap.js';
import { raceWithBoundedTimeout } from './exporters.js';

const TERMINATION_BUDGET_MS = 15_000;

export function installProcessShutdown(
  logger: Logger,
  cleanupSteps: readonly (() => Promise<unknown>)[],
) {
  let stopping = false;
  const shutdown = async (signal: 'SIGINT' | 'SIGTERM') => {
    if (stopping) return;
    stopping = true;
    const started = performance.now();
    const deadline = setTimeout(() => process.exit(1), TERMINATION_BUDGET_MS);
    deadline.unref();

    let failed = false;
    for (const cleanup of cleanupSteps) {
      try {
        await cleanup();
      } catch {
        failed = true;
      }
    }

    const durationMs = Math.round(performance.now() - started);
    logger.event({
      event: 'process_shutdown',
      timestamp: new Date().toISOString(),
      level: failed ? 'error' : 'info',
      outcome: failed ? 'failure' : 'success',
      reason: failed ? 'unexpected_error' : 'shutdown_requested',
      signal,
      durationMs,
    });

    clearTimeout(deadline);
    await raceWithBoundedTimeout(
      Promise.allSettled([loggerFactory.shutdown(), shutdownTelemetry()]),
      TERMINATION_BUDGET_MS - durationMs,
    );
    process.exit(failed ? 1 : 0);
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM').catch(() => process.exit(1));
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT').catch(() => process.exit(1));
  });
}
