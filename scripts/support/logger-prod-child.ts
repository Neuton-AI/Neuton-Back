import { apiLogger, loggerFactory } from '../../src/lib/logger/index.js';

apiLogger.info('prod fan-out test');
await loggerFactory.shutdown();
