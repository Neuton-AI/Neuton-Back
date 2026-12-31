import { readFileSync } from 'node:fs';
import { z } from 'zod';

const dataSourceMapSchema = z.object({
  DS_LOKI: z.string().min(1),
  DS_TEMPO: z.string().min(1),
  DS_MIMIR: z.string().min(1),
  DS_FARO: z.string().min(1).optional(),
});

const dashboardSectionSchema = z.object({
  list: z.array(z.unknown()),
});

const dashboardDocumentSchema = z.looseObject({
  templating: dashboardSectionSchema.optional(),
  annotations: dashboardSectionSchema.optional(),
});

const sharedDocumentSchema = z.object({
  templating: dashboardSectionSchema,
  annotations: dashboardSectionSchema,
});

export type DataSourceUidMap = z.infer<typeof dataSourceMapSchema>;

const approvedEnvironments = new Set([
  'production',
  'staging',
  'preview',
  'test',
]);

export function escapeLogQlValue(raw: string): string {
  return raw
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '')
    .replaceAll('\r', '');
}

export function buildScopedLookupQuery(params: {
  environment: string;
  servicePattern?: string;
  field: string;
  value: string;
}): string {
  if (!approvedEnvironments.has(params.environment)) {
    throw new Error(`Unsupported environment: ${params.environment}`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(params.field)) {
    throw new Error(`Invalid lookup field: ${params.field}`);
  }
  const services =
    params.servicePattern ?? 'neuton-api|neuton-worker|neuton-front';
  const escaped = escapeLogQlValue(params.value);
  return `{service_name=~"${escapeLogQlValue(services)}", deployment_environment_name="${params.environment}"} | json | ${params.field}="${escaped}"`;
}

export function buildTraceLink(params: {
  traceId?: string;
  traceFlags?: string;
  tempoUid: string;
}): string | undefined {
  if (
    params.traceFlags !== '01' ||
    !params.traceId ||
    !/^(?!0{32}$)[0-9a-f]{32}$/.test(params.traceId)
  ) {
    return undefined;
  }
  const encodedTrace = encodeURIComponent(params.traceId);
  const encodedDs = encodeURIComponent(params.tempoUid);
  return `/explore?left=%5B%22now-1h%22,%22now%22,%22${encodedDs}%22,%7B%22query%22:%22${encodedTrace}%22,%22queryType%22:%22traceql%22%7D%5D`;
}

function replacePlaceholders(raw: string, parsed: DataSourceUidMap): string {
  return raw
    .replaceAll('${DS_LOKI}', parsed.DS_LOKI)
    .replaceAll('${DS_TEMPO}', parsed.DS_TEMPO)
    .replaceAll('${DS_MIMIR}', parsed.DS_MIMIR)
    .replaceAll('${DS_FARO}', parsed.DS_FARO ?? parsed.DS_LOKI);
}

export function renderDashboard(
  dashboardFile: URL,
  dataSources: DataSourceUidMap,
): Record<string, unknown> {
  const parsed = dataSourceMapSchema.parse(dataSources);
  const sharedRaw = replacePlaceholders(
    readFileSync(new URL('./shared.json', import.meta.url), 'utf8'),
    parsed,
  );
  const shared = sharedDocumentSchema.parse(JSON.parse(sharedRaw));
  const dashboardRaw = replacePlaceholders(
    readFileSync(dashboardFile, 'utf8'),
    parsed,
  );
  const dashboard = dashboardDocumentSchema.parse(JSON.parse(dashboardRaw));

  return {
    ...dashboard,
    templating: {
      list: [...shared.templating.list, ...(dashboard.templating?.list ?? [])],
    },
    annotations: {
      list: [
        ...shared.annotations.list,
        ...(dashboard.annotations?.list ?? []),
      ],
    },
  };
}
