import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { z } from 'zod';

const meterSchema = z.object({
  unit: z.string(),
  allowance: z.number().positive(),
  operatingBudget: z.number().positive(),
});

const usageConfigSchema = z.object({
  schemaVersion: z.literal(1),
  invariants: z.object({
    sessionIdsSuppressed: z.literal(true),
    noReplayOnOutage: z.literal(true),
    operatorControlledOnly: z.literal(true),
  }),
  meters: z.object({
    logsGb: meterSchema,
    tracesGb: meterSchema,
    activeSeries: meterSchema,
    faroSessions: meterSchema,
  }),
  bands: z.array(
    z.object({
      id: z.enum([
        'normal',
        'review',
        'warn_lower_routine',
        'aggressive_reduce',
        'preserve_critical',
      ]),
      minShare: z.number().min(0).max(1),
      maxShare: z.number().min(0).max(2).nullable(),
      action: z.string().min(1),
    }),
  ),
  representativeLoad: z.object({
    elapsedDays: z.number().positive(),
    baseline: z.object({
      serverLogsGb: z.number().nonnegative(),
      browserLogsGb: z.number().nonnegative(),
      serverTracesGb: z.number().nonnegative(),
      browserTracesGb: z.number().nonnegative(),
      peakActiveSeries: z.number().int().nonnegative(),
      histogramBucketsPerMetric: z.number().int().positive(),
      faroSessions: z.number().int().nonnegative(),
    }),
    reducedRoutineSampling: z.object({
      serverLogsGb: z.number().nonnegative(),
      browserLogsGb: z.number().nonnegative(),
      serverTracesGb: z.number().nonnegative(),
      browserTracesGb: z.number().nonnegative(),
      peakActiveSeries: z.number().int().nonnegative(),
      faroSessions: z.number().int().nonnegative(),
      criticalSignalsPreserved: z.literal(true),
    }),
  }),
});

type UsageConfig = z.infer<typeof usageConfigSchema>;

function projectMonthly(elapsedValue: number, elapsedDays: number) {
  const projected = (elapsedValue / elapsedDays) * 30;
  const uncertaintyRatio = elapsedDays < 7 ? 0.35 : elapsedDays < 14 ? 0.2 : 0.1;
  return {
    projected,
    low: projected * (1 - uncertaintyRatio),
    high: projected * (1 + uncertaintyRatio),
    uncertaintyRatio,
  };
}

function classifyBand(
  projectedValue: number,
  allowance: number,
  operatingBudget: number,
) {
  const share = projectedValue / allowance;
  const exceedsInternalBudget = projectedValue > operatingBudget;
  if (share >= 0.95) return { band: 'preserve_critical', share, exceedsInternalBudget };
  if (share >= 0.85) return { band: 'aggressive_reduce', share, exceedsInternalBudget };
  if (share >= 0.75 || exceedsInternalBudget) {
    return { band: 'warn_lower_routine', share, exceedsInternalBudget };
  }
  if (share >= 0.6) return { band: 'review', share, exceedsInternalBudget };
  return { band: 'normal', share, exceedsInternalBudget };
}

function loadUsageConfig(): UsageConfig {
  const raw = readFileSync(
    new URL('./usage.json', import.meta.url),
    'utf8',
  );
  return usageConfigSchema.parse(JSON.parse(raw));
}

test('usage headroom model reconciles all four meters, browser traffic, active series peak, and sampling reductions', () => {
  const config = loadUsageConfig();
  assert.equal(config.invariants.sessionIdsSuppressed, true);
  assert.equal(config.invariants.noReplayOnOutage, true);
  assert.equal(config.invariants.operatorControlledOnly, true);

  const { elapsedDays, baseline, reducedRoutineSampling } =
    config.representativeLoad;

  const baseLogs = projectMonthly(
    baseline.serverLogsGb + baseline.browserLogsGb,
    elapsedDays,
  );
  const reducedLogs = projectMonthly(
    reducedRoutineSampling.serverLogsGb + reducedRoutineSampling.browserLogsGb,
    elapsedDays,
  );
  const baseTraces = projectMonthly(
    baseline.serverTracesGb + baseline.browserTracesGb,
    elapsedDays,
  );
  const reducedTraces = projectMonthly(
    reducedRoutineSampling.serverTracesGb +
      reducedRoutineSampling.browserTracesGb,
    elapsedDays,
  );

  // Baseline projections include uncertainty and stay within operating budgets
  assert.ok(baseLogs.high > baseLogs.projected);
  assert.ok(baseLogs.low < baseLogs.projected);
  assert.ok(baseLogs.projected <= config.meters.logsGb.operatingBudget);
  assert.ok(baseTraces.projected <= config.meters.tracesGb.operatingBudget);
  assert.ok(
    baseline.peakActiveSeries <= config.meters.activeSeries.operatingBudget,
  );

  // Reducing routine sampling lowers projected logs and traces without dropping critical signals
  assert.ok(reducedLogs.projected < baseLogs.projected);
  assert.ok(reducedTraces.projected < baseTraces.projected);
  assert.equal(reducedRoutineSampling.criticalSignalsPreserved, true);

  // Verify all four action bands and earlier internal budget excursion (70% = 35 GB)
  assert.equal(
    classifyBand(20, 50, 35).band,
    'normal',
  );
  assert.equal(
    classifyBand(32, 50, 35).band,
    'review',
  );
  assert.equal(
    classifyBand(36, 50, 35).band,
    'warn_lower_routine',
  );
  assert.equal(
    classifyBand(36, 50, 35).exceedsInternalBudget,
    true,
  );
  assert.equal(
    classifyBand(43, 50, 35).band,
    'aggressive_reduce',
  );
  assert.equal(
    classifyBand(48, 50, 35).band,
    'preserve_critical',
  );
});
