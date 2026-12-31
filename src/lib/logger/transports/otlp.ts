import { logs, SeverityNumber } from '@opentelemetry/api';
import { pino } from 'pino';
import { getTelemetryState } from '../../../telemetry/active.js';
import type { LogLevel } from '../types.js';
import type { Transport } from './index.js';
import { PrettyTransport } from './pretty.js';

const severity: Record<LogLevel, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
  fatal: SeverityNumber.FATAL,
};

export function createApplicationTransport(production: boolean): Transport {
  const pretty = production ? undefined : new PrettyTransport();
  const json = production
    ? pino({
        level: 'trace',
        base: null,
        formatters: { level: (label) => ({ level: label }) },
      })
    : undefined;

  return {
    write(level, message, meta) {
      const telemetry = getTelemetryState();
      if (telemetry?.delivery.isApplicationLoggingSilenced()) {
        telemetry.delivery.logs.recordSuppressedStdoutLog();
        telemetry.delivery.logs.recordDroppedOutage();
        return;
      }
      pretty?.write(level, message, meta);
      json?.[level](meta, message);
      if (!telemetry?.enabledSignals.includes('logs')) return;

      logs.getLogger('neuton.application').emit({
        severityNumber: severity[level],
        severityText: level,
        body: JSON.stringify({ ...meta, level }),
        ...(typeof meta.timestamp === 'string' && {
          timestamp: new Date(meta.timestamp),
        }),
      });
    },
    async flush() {
      await pretty?.flush();
    },
  };
}
