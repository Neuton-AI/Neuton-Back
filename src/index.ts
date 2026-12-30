import { buildApp } from './app.js';
import { sql as connection, db } from './db/client.js';
import { env } from './env.js';
import { apiLogger, loggerFactory } from './lib/logger/index.js';
import { deleteObject } from './lib/storage.js';
import { StorageCleanupDispatcher } from './lib/storageCleanup.js';
import { expireStagedRecipePhotos } from './modules/recipes/recipe-photos.persistence.js';
import { shutdownTelemetry } from './telemetry/bootstrap.js';
import { installProcessShutdown } from './telemetry/process-shutdown.js';

const app = await buildApp();
const cleanup = new StorageCleanupDispatcher({
  db,
  deleteObject,
  log: apiLogger,
  beforeDrain: async () => {
    await expireStagedRecipePhotos(db);
  },
});
try {
  await app.listen(env.PORT, '0.0.0.0');
  apiLogger.event({
    event: 'process_started',
    level: 'info',
    timestamp: new Date().toISOString(),
  });
  cleanup.start();
} catch {
  apiLogger.event({
    event: 'process_start_failed',
    timestamp: new Date().toISOString(),
    level: 'error',
    reason: 'startup_failed',
  });
  await app.close().catch(() => undefined);
  await connection.end({ timeout: 5 }).catch(() => undefined);
  await Promise.allSettled([loggerFactory.shutdown(), shutdownTelemetry()]);
  process.exit(1);
}

installProcessShutdown(apiLogger, [
  () => app.close(),
  () => cleanup.stop(),
  () => connection.end({ timeout: 5 }),
]);
