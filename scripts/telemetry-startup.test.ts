import './support/testEnv.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { z } from 'zod';
import {
  createApprovedInstrumentations,
  resolveLocalTraceEndpoint,
  SanitizingSpanProcessor,
} from '../src/telemetry/bootstrap.js';
import {
  APPROVED_RESOURCE_ATTRIBUTE_KEYS,
  createTelemetryResource,
  resolveTelemetryIdentity,
} from '../src/telemetry/resources.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const COMPILED_BOOTSTRAP = join(ROOT_DIR, 'dist', 'telemetry', 'bootstrap.js');
const COMPILED_APP = join(ROOT_DIR, 'dist', 'app.js');
const COMPILED_WORKER = join(ROOT_DIR, 'dist', 'worker.js');
const OTEL_API_URL = import.meta.resolve('@opentelemetry/api');
const FULL_RENDER_SHA = 'b436195e39710248fb34fab078ad580f0475d90e';
const SHARED_INSTANCE_ID = 'srv-shared-instance-01';

const packageJsonSchema = z.object({
  scripts: z.record(z.string(), z.string()),
  dependencies: z.record(z.string(), z.string()),
});

const bootReportSchema = z.object({
  serviceName: z.string(),
  environment: z.string(),
  version: z.string(),
  instanceId: z.string().optional(),
  processId: z.string(),
  serviceInstanceId: z.string(),
  mode: z.enum(['noop', 'local-capture', 'custom']),
  initCount: z.number(),
  sameHandleOnReinit: z.boolean(),
  instrumentations: z.array(z.string()),
  sourceMapsEnabled: z.boolean(),
  mappedStackHasSourceTs: z.boolean().optional(),
  httpStatus: z.number().optional(),
  workerImportOk: z.boolean().optional(),
});

const otlpAnyValueSchema = z.object({
  stringValue: z.string().optional(),
  intValue: z.union([z.string(), z.number()]).optional(),
  boolValue: z.boolean().optional(),
});

const otlpKeyValueSchema = z.object({
  key: z.string(),
  value: otlpAnyValueSchema,
});

const otlpSpanSchema = z.object({
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().optional(),
  name: z.string(),
  kind: z.number(),
  attributes: z.array(otlpKeyValueSchema).optional(),
  events: z
    .array(
      z.object({
        name: z.string(),
        attributes: z.array(otlpKeyValueSchema).optional(),
      }),
    )
    .optional(),
  status: z
    .object({
      code: z.number().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const otlpExportSchema = z.object({
  resourceSpans: z.array(
    z.object({
      resource: z
        .object({
          attributes: z.array(otlpKeyValueSchema).optional(),
        })
        .optional(),
      scopeSpans: z.array(
        z.object({
          scope: z
            .object({
              name: z.string().optional(),
            })
            .optional(),
          spans: z.array(otlpSpanSchema).optional(),
        }),
      ),
    }),
  ),
});

interface CapturedRequest {
  readonly url: string;
  readonly rawBody: string;
}

interface CaptureServer {
  readonly url: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}

interface ChildResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runChild(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<ChildResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [...args], {
      cwd: ROOT_DIR,
      env,
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once('error', rejectRun);
    child.once('close', (status) => {
      resolveRun({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function ensureCompiledDist(): void {
  if (
    existsSync(COMPILED_BOOTSTRAP) &&
    existsSync(COMPILED_APP) &&
    existsSync(COMPILED_WORKER)
  ) {
    return;
  }
  const build = spawnSync(
    process.execPath,
    ['./node_modules/typescript-7/bin/tsc', '-p', 'tsconfig.build.json'],
    { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(build.status, 0, build.stderr || build.stdout);
}

async function startCaptureServer(
  shouldHoldResponse: (body: string) => boolean = () => false,
): Promise<CaptureServer> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url ?? '/', rawBody });
      if (shouldHoldResponse(rawBody)) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/v1/traces`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) rejectClose(error);
          else resolveClose();
        });
        server.closeAllConnections();
      }),
  };
}

function buildIsolatedChildEnv(
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NEUTON_SKIP_ENV_FILES: '1',
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
    DIRECT_DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
    UPSTASH_REDIS_URL: 'redis://127.0.0.1:1',
    SCRAPY_API_BASE_URL: 'https://scrapy.invalid',
    SCRAPY_API_KEY: 'synthetic-scrapy-key',
    R2_ACCOUNT_ID: 'placeholder-account',
    R2_ACCESS_KEY_ID: 'placeholder-access-key',
    R2_SECRET_ACCESS_KEY: 'placeholder-secret-key',
    R2_BUCKET_NAME: 'neuton-receipts-test',
    GEMINI_API_KEY: 'placeholder-gemini-key',
  };
  Reflect.deleteProperty(childEnv, 'NEUTON_TELEMETRY_DISABLE_AUTO_INIT');
  Reflect.deleteProperty(childEnv, 'NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT');
  Reflect.deleteProperty(childEnv, 'NEUTON_SERVICE_NAME');
  Reflect.deleteProperty(childEnv, 'NEUTON_DEPLOYMENT_ENVIRONMENT');
  Reflect.deleteProperty(childEnv, 'LOG_ENV');
  Reflect.deleteProperty(childEnv, 'RENDER_GIT_COMMIT');
  Reflect.deleteProperty(childEnv, 'RENDER_INSTANCE_ID');
  Reflect.deleteProperty(childEnv, 'GIT_SHA');
  Reflect.deleteProperty(childEnv, 'APP_VERSION');
  Reflect.deleteProperty(childEnv, 'OTEL_EXPORTER_OTLP_ENDPOINT');
  Reflect.deleteProperty(childEnv, 'OTEL_TRACES_EXPORTER');

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(childEnv, key);
    else childEnv[key] = value;
  }
  return childEnv;
}

function parseReportFromStdout(stdout: string) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('BOOT_REPORT:'));
  assert.equal(
    lines.length,
    1,
    `Expected one BOOT_REPORT line, got:\n${stdout}`,
  );
  const payload = lines[0]?.slice('BOOT_REPORT:'.length) ?? '';
  return bootReportSchema.parse(JSON.parse(payload));
}

function attributeMap(
  attributes: readonly z.infer<typeof otlpKeyValueSchema>[] | undefined,
): Record<string, string | number | boolean | undefined> {
  const out: Record<string, string | number | boolean | undefined> = {};
  for (const item of attributes ?? []) {
    out[item.key] =
      item.value.stringValue ?? item.value.intValue ?? item.value.boolValue;
  }
  return out;
}

test('package.json pins exact OTel packages, excludes unsafe auto-instrumentations, and preloads bootstrap', () => {
  const pkg = packageJsonSchema.parse(
    JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')),
  );

  for (const scriptName of ['start', 'start:worker'] as const) {
    const command = pkg.scripts[scriptName] ?? '';
    assert.match(command, /--enable-source-maps/);
    assert.match(command, /--import \.\/dist\/telemetry\/bootstrap\.js/);
  }
  for (const scriptName of ['dev', 'dev:worker'] as const) {
    const command = pkg.scripts[scriptName] ?? '';
    assert.match(command, /--enable-source-maps/);
    assert.match(command, /--import \.\/src\/telemetry\/bootstrap\.ts/);
  }

  const otelDeps = Object.entries(pkg.dependencies).filter(([name]) =>
    name.startsWith('@opentelemetry/'),
  );
  assert.ok(otelDeps.length >= 8);
  for (const [name, version] of otelDeps) {
    assert.match(
      version,
      /^\d+\.\d+\.\d+$/,
      `Expected exact pinned version for ${name}, got ${version}`,
    );
  }

  for (const forbidden of [
    '@opentelemetry/auto-instrumentations-node',
    '@opentelemetry/instrumentation-fs',
    '@opentelemetry/instrumentation-pg',
    '@opentelemetry/instrumentation-ioredis',
    '@opentelemetry/instrumentation-express',
    '@opentelemetry/instrumentation-nestjs-core',
  ]) {
    assert.equal(pkg.dependencies[forbidden], undefined);
  }
});

test('resource identity resolves service, environment, full version, and distinct per-boot instance IDs', () => {
  const apiIdentity = resolveTelemetryIdentity({
    argv: ['node', '/srv/app/dist/index.js'],
    env: {
      NODE_ENV: 'production',
      RENDER_GIT_COMMIT: FULL_RENDER_SHA,
      RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
    },
  });
  const workerIdentity = resolveTelemetryIdentity({
    argv: ['node', '/srv/app/dist/worker.js'],
    env: {
      NODE_ENV: 'production',
      RENDER_GIT_COMMIT: FULL_RENDER_SHA,
      RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
    },
  });

  assert.equal(apiIdentity.serviceName, 'neuton-api');
  assert.equal(workerIdentity.serviceName, 'neuton-worker');
  assert.equal(apiIdentity.environment, 'production');
  assert.equal(workerIdentity.environment, 'production');
  assert.equal(apiIdentity.version, FULL_RENDER_SHA);
  assert.equal(workerIdentity.version, FULL_RENDER_SHA);
  assert.equal(apiIdentity.instanceId, SHARED_INSTANCE_ID);
  assert.equal(workerIdentity.instanceId, SHARED_INSTANCE_ID);
  assert.notEqual(apiIdentity.processId, workerIdentity.processId);
  assert.notEqual(
    apiIdentity.serviceInstanceId,
    workerIdentity.serviceInstanceId,
  );
  assert.ok(apiIdentity.serviceInstanceId.startsWith(`${SHARED_INSTANCE_ID}.`));
  assert.ok(
    workerIdentity.serviceInstanceId.startsWith(`${SHARED_INSTANCE_ID}.`),
  );

  const apiResource = createTelemetryResource(apiIdentity);
  assert.deepEqual(
    Object.keys(apiResource.attributes).sort(),
    [...APPROVED_RESOURCE_ATTRIBUTE_KEYS].sort(),
  );

  const missingProdVersion = resolveTelemetryIdentity({
    argv: ['node', '/srv/app/dist/index.js'],
    env: { NODE_ENV: 'production' },
  });
  assert.equal(missingProdVersion.version, 'unknown');
  assert.equal(missingProdVersion.instanceId, undefined);
  assert.equal(
    missingProdVersion.serviceInstanceId,
    missingProdVersion.processId,
  );

  const fallbackSha = resolveTelemetryIdentity({
    argv: ['node', '/srv/app/src/worker.ts'],
    env: {
      NODE_ENV: 'development',
      LOG_ENV: 'staging',
      GIT_SHA: '1234567890abcdef1234567890abcdef12345678',
      NEUTON_SERVICE_NAME: 'gemini',
    },
  });
  assert.equal(fallbackSha.serviceName, 'neuton-worker');
  assert.equal(fallbackSha.environment, 'staging');
  assert.equal(fallbackSha.version, '1234567890abcdef1234567890abcdef12345678');
});

test('instrumentation allowlist and local capture endpoint validation enforce narrow safe boundaries', () => {
  assert.deepEqual(
    createApprovedInstrumentations('neuton-api').map(
      (item) => item.instrumentationName,
    ),
    ['@opentelemetry/instrumentation-http'],
  );
  assert.deepEqual(createApprovedInstrumentations('neuton-worker'), []);

  assert.equal(
    resolveLocalTraceEndpoint('http://127.0.0.1:4318/v1/traces'),
    'http://127.0.0.1:4318/v1/traces',
  );
  assert.equal(
    resolveLocalTraceEndpoint('http://localhost:4318/v1/traces'),
    'http://localhost:4318/v1/traces',
  );
  assert.equal(
    resolveLocalTraceEndpoint('https://127.0.0.1:4318/v1/traces'),
    undefined,
  );
  assert.equal(
    resolveLocalTraceEndpoint('https://otlp.grafana.net/otlp/v1/traces'),
    undefined,
  );
  assert.equal(
    resolveLocalTraceEndpoint('http://user:pass@127.0.0.1:4318/v1/traces'),
    undefined,
  );
  assert.equal(resolveLocalTraceEndpoint('not-a-url'), undefined);
});

test('SanitizingSpanProcessor strips unsafe automatic DB, HTTP, header, and exception fields while keeping safe controls', async () => {
  const exporter = new InMemorySpanExporter();
  const processor = new SanitizingSpanProcessor(
    new SimpleSpanProcessor({ exporter }),
  );
  const provider = new TracerProvider({ spanProcessors: [processor] });
  const tracer = provider.getTracer('t07-sanitizer');
  const span = tracer.startSpan('http.probe');
  span.setAttributes({
    'http.request.method': 'GET',
    'http.response.status_code': 500,
    'url.path': '/api/v1/private/123',
    'url.query': 'token=secret_query_canary',
    'url.full': 'https://storage.invalid/signed?sig=secret',
    'user_agent.original': 'private-agent-canary',
    'client.address': '203.0.113.10',
    'http.request.header.authorization': ['Bearer secret-header'],
    'db.statement': 'SELECT * FROM users WHERE email = $1',
    'db.query.text': 'SELECT secret FROM receipts',
    'db.query.parameter.1': 'private-bind',
    'exception.message': 'raw secret error text',
    'exception.stacktrace': 'Error: raw stack',
  });
  span.recordException(new Error('raw exception event canary'));
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: 'raw status description canary',
  });
  span.end();
  await provider.forceFlush();

  const finished = exporter.getFinishedSpans();
  assert.equal(finished.length, 1);
  const [exported] = finished;
  assert.ok(exported);
  assert.deepEqual(exported.attributes, {
    'http.request.method': 'GET',
    'http.response.status_code': 500,
  });
  assert.deepEqual(exported.events, []);
  assert.deepEqual(exported.status, { code: SpanStatusCode.ERROR });
  await provider.shutdown();
});

test('compiled boot stays local-inert by default with zero network exports even if OTEL_EXPORTER_OTLP_ENDPOINT is set', async () => {
  ensureCompiledDist();
  const capture = await startCaptureServer();
  const tempDir = mkdtempSync(join(tmpdir(), 'neuton-t07-noop-'));
  const entryPath = join(tempDir, 'index.js');

  try {
    writeFileSync(join(tempDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    const bootstrapUrl = pathToFileURL(COMPILED_BOOTSTRAP).href;
    writeFileSync(
      entryPath,
      [
        `import { readFile } from 'node:fs/promises';`,
        `import { trace } from ${JSON.stringify(OTEL_API_URL)};`,
        `import { getTelemetryState, initTelemetry, shutdownTelemetry } from ${JSON.stringify(bootstrapUrl)};`,
        `const initial = getTelemetryState();`,
        `if (!initial) throw new Error('Telemetry not initialized before entrypoint import');`,
        `const second = initTelemetry();`,
        `await readFile(${JSON.stringify(join(ROOT_DIR, 'package.json'))}, 'utf8');`,
        `const span = trace.getTracer('t07-noop').startSpan('noop.probe');`,
        `span.end();`,
        `console.log('BOOT_REPORT:' + JSON.stringify({`,
        `  serviceName: initial.identity.serviceName,`,
        `  environment: initial.identity.environment,`,
        `  version: initial.identity.version,`,
        `  instanceId: initial.identity.instanceId,`,
        `  processId: initial.identity.processId,`,
        `  serviceInstanceId: initial.identity.serviceInstanceId,`,
        `  mode: initial.mode,`,
        `  initCount: initial.initCount,`,
        `  sameHandleOnReinit: second === initial,`,
        `  instrumentations: initial.instrumentations,`,
        `  sourceMapsEnabled: initial.sourceMapsEnabled,`,
        `}));`,
        `await shutdownTelemetry();`,
      ].join('\n'),
      'utf8',
    );

    const run = await runChild(
      [
        '--enable-source-maps',
        '--import',
        './dist/telemetry/bootstrap.js',
        entryPath,
      ],
      buildIsolatedChildEnv({
        OTEL_EXPORTER_OTLP_ENDPOINT: capture.url,
        OTEL_TRACES_EXPORTER: 'otlp',
        RENDER_GIT_COMMIT: FULL_RENDER_SHA,
        RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
      }),
    );

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const report = parseReportFromStdout(run.stdout);
    assert.equal(report.mode, 'noop');
    assert.equal(report.initCount, 1);
    assert.equal(report.sameHandleOnReinit, true);
    assert.equal(report.sourceMapsEnabled, true);
    assert.equal(report.serviceName, 'neuton-api');
    assert.equal(capture.requests.length, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await capture.close();
  }
});

test('separate compiled API and worker boots on a shared instance emit distinct identities, one HTTP root, no fs spans, and sanitized OTLP bytes', async () => {
  ensureCompiledDist();
  const apiCapture = await startCaptureServer();
  const workerCapture = await startCaptureServer();
  const tempDir = mkdtempSync(join(tmpdir(), 'neuton-t07-compiled-'));
  const apiEntry = join(tempDir, 'index.js');
  const workerEntry = join(tempDir, 'worker.js');

  const incomingTraceId = '11111111111111111111111111111111';
  const incomingParentSpanId = '2222222222222222';
  const traceparent = `00-${incomingTraceId}-${incomingParentSpanId}-01`;

  try {
    writeFileSync(join(tempDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    const bootstrapUrl = pathToFileURL(COMPILED_BOOTSTRAP).href;
    const appUrl = pathToFileURL(COMPILED_APP).href;
    const workerUrl = pathToFileURL(COMPILED_WORKER).href;
    const errorsUrl = pathToFileURL(
      join(ROOT_DIR, 'dist', 'lib', 'errors.js'),
    ).href;

    writeFileSync(
      apiEntry,
      [
        `import { readFile } from 'node:fs/promises';`,
        `import { buildApp } from ${JSON.stringify(appUrl)};`,
        `import { conflict } from ${JSON.stringify(errorsUrl)};`,
        `import { getTelemetryState, initTelemetry, shutdownTelemetry } from ${JSON.stringify(bootstrapUrl)};`,
        `const initial = getTelemetryState();`,
        `if (!initial) throw new Error('Telemetry not initialized before API import');`,
        `const second = initTelemetry();`,
        `await readFile(${JSON.stringify(join(ROOT_DIR, 'package.json'))}, 'utf8');`,
        `const mappedError = conflict('probe');`,
        `const mappedStackHasSourceTs = (mappedError.stack ?? '').includes('src') && (mappedError.stack ?? '').includes('errors.ts');`,
        `const app = await buildApp({ logger: false });`,
        `await app.listen(0, '127.0.0.1');`,
        `const url = await app.getUrl();`,
        `const res = await fetch(url + '/health?token=secret_query_canary&email=customer@example.test', {`,
        `  headers: {`,
        `    'traceparent': ${JSON.stringify(traceparent)},`,
        `    'user-agent': 'private-ua-canary',`,
        `    'authorization': 'Bearer secret-bearer-canary',`,
        `  },`,
        `});`,
        `const httpStatus = res.status;`,
        `await app.close();`,
        `await shutdownTelemetry();`,
        `console.log('BOOT_REPORT:' + JSON.stringify({`,
        `  serviceName: initial.identity.serviceName,`,
        `  environment: initial.identity.environment,`,
        `  version: initial.identity.version,`,
        `  instanceId: initial.identity.instanceId,`,
        `  processId: initial.identity.processId,`,
        `  serviceInstanceId: initial.identity.serviceInstanceId,`,
        `  mode: initial.mode,`,
        `  initCount: initial.initCount,`,
        `  sameHandleOnReinit: second === initial,`,
        `  instrumentations: initial.instrumentations,`,
        `  sourceMapsEnabled: initial.sourceMapsEnabled,`,
        `  mappedStackHasSourceTs,`,
        `  httpStatus,`,
        `}));`,
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      workerEntry,
      [
        `import { readFile } from 'node:fs/promises';`,
        `import { trace } from ${JSON.stringify(OTEL_API_URL)};`,
        `import { runJob } from ${JSON.stringify(workerUrl)};`,
        `import { getTelemetryState, initTelemetry, shutdownTelemetry } from ${JSON.stringify(bootstrapUrl)};`,
        `const initial = getTelemetryState();`,
        `if (!initial) throw new Error('Telemetry not initialized before worker import');`,
        `const second = initTelemetry();`,
        `await readFile(${JSON.stringify(join(ROOT_DIR, 'package.json'))}, 'utf8');`,
        `const span = trace.getTracer('neuton-worker-boot').startSpan('worker.boot.probe');`,
        `span.setAttribute('operation', 'worker.boot');`,
        `span.end();`,
        `await shutdownTelemetry();`,
        `console.log('BOOT_REPORT:' + JSON.stringify({`,
        `  serviceName: initial.identity.serviceName,`,
        `  environment: initial.identity.environment,`,
        `  version: initial.identity.version,`,
        `  instanceId: initial.identity.instanceId,`,
        `  processId: initial.identity.processId,`,
        `  serviceInstanceId: initial.identity.serviceInstanceId,`,
        `  mode: initial.mode,`,
        `  initCount: initial.initCount,`,
        `  sameHandleOnReinit: second === initial,`,
        `  instrumentations: initial.instrumentations,`,
        `  sourceMapsEnabled: initial.sourceMapsEnabled,`,
        `  workerImportOk: typeof runJob === 'function',`,
        `}));`,
      ].join('\n'),
      'utf8',
    );

    const apiRun = await runChild(
      [
        '--enable-source-maps',
        '--import',
        './dist/telemetry/bootstrap.js',
        apiEntry,
      ],
      buildIsolatedChildEnv({
        RENDER_GIT_COMMIT: FULL_RENDER_SHA,
        RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
        NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT: apiCapture.url,
        TELEMETRY_TRACE_PROBE_PERCENT: '100',
      }),
    );
    assert.equal(apiRun.status, 0, apiRun.stderr || apiRun.stdout);

    const workerRun = await runChild(
      [
        '--enable-source-maps',
        '--import',
        './dist/telemetry/bootstrap.js',
        workerEntry,
      ],
      buildIsolatedChildEnv({
        RENDER_GIT_COMMIT: FULL_RENDER_SHA,
        RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
        NEUTON_TELEMETRY_LOCAL_TRACE_ENDPOINT: workerCapture.url,
        TELEMETRY_TRACE_UNKNOWN_PERCENT: '100',
      }),
    );
    assert.equal(workerRun.status, 0, workerRun.stderr || workerRun.stdout);

    const apiReport = parseReportFromStdout(apiRun.stdout);
    const workerReport = parseReportFromStdout(workerRun.stdout);

    assert.equal(apiReport.serviceName, 'neuton-api');
    assert.equal(workerReport.serviceName, 'neuton-worker');
    assert.equal(apiReport.environment, 'production');
    assert.equal(workerReport.environment, 'production');
    assert.equal(apiReport.version, FULL_RENDER_SHA);
    assert.equal(workerReport.version, FULL_RENDER_SHA);
    assert.equal(apiReport.instanceId, SHARED_INSTANCE_ID);
    assert.equal(workerReport.instanceId, SHARED_INSTANCE_ID);
    assert.notEqual(apiReport.processId, workerReport.processId);
    assert.notEqual(
      apiReport.serviceInstanceId,
      workerReport.serviceInstanceId,
    );
    assert.equal(apiReport.initCount, 1);
    assert.equal(workerReport.initCount, 1);
    assert.equal(apiReport.sameHandleOnReinit, true);
    assert.equal(workerReport.sameHandleOnReinit, true);
    assert.equal(apiReport.mode, 'local-capture');
    assert.equal(workerReport.mode, 'local-capture');
    assert.equal(apiReport.sourceMapsEnabled, true);
    assert.equal(workerReport.sourceMapsEnabled, true);
    assert.equal(apiReport.mappedStackHasSourceTs, true);
    assert.equal(apiReport.httpStatus, 200);
    assert.equal(workerReport.workerImportOk, true);
    assert.deepEqual(apiReport.instrumentations, [
      '@opentelemetry/instrumentation-http',
    ]);
    assert.deepEqual(workerReport.instrumentations, []);

    assert.ok(apiCapture.requests.length > 0, 'Expected API OTLP trace export');
    const apiAllRaw = apiCapture.requests.map((r) => r.rawBody).join('\n');
    assert.ok(apiAllRaw.includes('neuton-api'));
    assert.ok(apiAllRaw.includes(FULL_RENDER_SHA));
    for (const canary of [
      'secret_query_canary',
      'customer@example.test',
      'private-ua-canary',
      'secret-bearer-canary',
      'url.query',
      'url.path',
      'user_agent.original',
      'client.address',
      'http.request.header',
    ]) {
      assert.equal(
        apiAllRaw.includes(canary),
        false,
        `Sensitive canary leaked in API OTLP export: ${canary}`,
      );
    }

    const apiExportedSpans: z.infer<typeof otlpSpanSchema>[] = [];
    for (const req of apiCapture.requests) {
      const parsed = otlpExportSchema.parse(JSON.parse(req.rawBody));
      for (const rs of parsed.resourceSpans) {
        const resAttrs = attributeMap(rs.resource?.attributes);
        assert.deepEqual(
          Object.keys(resAttrs).sort(),
          [...APPROVED_RESOURCE_ATTRIBUTE_KEYS].sort(),
        );
        assert.equal(resAttrs['service.name'], 'neuton-api');
        assert.equal(resAttrs['deployment.environment.name'], 'production');
        assert.equal(resAttrs['service.version'], FULL_RENDER_SHA);
        assert.equal(
          resAttrs['service.instance.id'],
          apiReport.serviceInstanceId,
        );
        for (const ss of rs.scopeSpans) {
          assert.notEqual(ss.scope?.name, '@opentelemetry/instrumentation-fs');
          for (const span of ss.spans ?? []) {
            apiExportedSpans.push(span);
          }
        }
      }
    }

    const serverSpans = apiExportedSpans.filter((span) => span.kind === 2);
    const clientSpans = apiExportedSpans.filter((span) => span.kind === 3);
    const fsSpans = apiExportedSpans.filter((span) =>
      span.name.toLowerCase().startsWith('fs '),
    );
    assert.equal(
      serverSpans.length,
      1,
      `Expected exactly one HTTP server root span, got ${serverSpans.length}`,
    );
    assert.equal(clientSpans.length, 0);
    assert.equal(fsSpans.length, 0);
    const [serverSpan] = serverSpans;
    assert.ok(serverSpan);
    assert.equal(serverSpan.traceId, incomingTraceId);
    assert.equal(serverSpan.parentSpanId, incomingParentSpanId);

    assert.ok(
      workerCapture.requests.length > 0,
      'Expected worker OTLP trace export',
    );
    const workerExportedSpans: z.infer<typeof otlpSpanSchema>[] = [];
    for (const req of workerCapture.requests) {
      const parsed = otlpExportSchema.parse(JSON.parse(req.rawBody));
      for (const rs of parsed.resourceSpans) {
        const resAttrs = attributeMap(rs.resource?.attributes);
        assert.deepEqual(
          Object.keys(resAttrs).sort(),
          [...APPROVED_RESOURCE_ATTRIBUTE_KEYS].sort(),
        );
        assert.equal(resAttrs['service.name'], 'neuton-worker');
        assert.equal(resAttrs['deployment.environment.name'], 'production');
        assert.equal(resAttrs['service.version'], FULL_RENDER_SHA);
        assert.equal(
          resAttrs['service.instance.id'],
          workerReport.serviceInstanceId,
        );
        for (const ss of rs.scopeSpans) {
          assert.notEqual(ss.scope?.name, '@opentelemetry/instrumentation-fs');
          for (const span of ss.spans ?? []) {
            workerExportedSpans.push(span);
          }
        }
      }
    }
    assert.equal(workerExportedSpans.length, 1);
    const [workerSpan] = workerExportedSpans;
    assert.ok(workerSpan);
    assert.equal(workerSpan.name, 'worker.boot.probe');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await apiCapture.close();
    await workerCapture.close();
  }
});

test('dev tsx preload initializes API and worker once before application imports in local-inert mode', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'neuton-t07-dev-'));
  const apiEntry = join(tempDir, 'index.ts');
  const workerEntry = join(tempDir, 'worker.ts');
  const srcBootstrap = join(ROOT_DIR, 'src', 'telemetry', 'bootstrap.ts');

  try {
    writeFileSync(join(tempDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    const bootstrapUrl = pathToFileURL(srcBootstrap).href;
    const body = [
      `import { getTelemetryState, initTelemetry, shutdownTelemetry } from ${JSON.stringify(bootstrapUrl)};`,
      `const initial = getTelemetryState();`,
      `if (!initial) throw new Error('Dev telemetry not initialized before import');`,
      `const second = initTelemetry();`,
      `console.log('BOOT_REPORT:' + JSON.stringify({`,
      `  serviceName: initial.identity.serviceName,`,
      `  environment: initial.identity.environment,`,
      `  version: initial.identity.version,`,
      `  instanceId: initial.identity.instanceId,`,
      `  processId: initial.identity.processId,`,
      `  serviceInstanceId: initial.identity.serviceInstanceId,`,
      `  mode: initial.mode,`,
      `  initCount: initial.initCount,`,
      `  sameHandleOnReinit: second === initial,`,
      `  instrumentations: initial.instrumentations,`,
      `  sourceMapsEnabled: initial.sourceMapsEnabled,`,
      `}));`,
      `await shutdownTelemetry();`,
    ].join('\n');

    writeFileSync(apiEntry, body, 'utf8');
    writeFileSync(workerEntry, body, 'utf8');

    for (const [entryPath, expectedService] of [
      [apiEntry, 'neuton-api'],
      [workerEntry, 'neuton-worker'],
    ] as const) {
      const run = await runChild(
        [
          '--enable-source-maps',
          '--import',
          'tsx',
          '--import',
          './src/telemetry/bootstrap.ts',
          entryPath,
        ],
        buildIsolatedChildEnv({
          NODE_ENV: 'development',
          APP_ORIGIN: 'http://localhost:5173',
        }),
      );
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const report = parseReportFromStdout(run.stdout);
      assert.equal(report.serviceName, expectedService);
      assert.equal(report.environment, 'development');
      assert.equal(report.version, 'dev');
      assert.equal(report.mode, 'noop');
      assert.equal(report.initCount, 1);
      assert.equal(report.sameHandleOnReinit, true);
      assert.equal(report.sourceMapsEnabled, true);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('compiled API and worker each emit one startup and shutdown with a slow collector', {
  timeout: 80_000,
}, async () => {
  ensureCompiledDist();
  const capture = await startCaptureServer((body) =>
    body.includes('process_shutdown'),
  );
  const listener = await startCaptureServer();
  const apiPort = new URL(listener.url).port;
  await listener.close();

  const startupRecord = z.object({
    event: z.string(),
    service: z.string(),
    environment: z.string(),
    version: z.string(),
    instanceId: z.string(),
    processId: z.string(),
  });
  const records = z.object({
    resourceLogs: z.array(
      z.object({
        resource: z.object({ attributes: z.array(otlpKeyValueSchema) }),
        scopeLogs: z.array(
          z.object({
            logRecords: z.array(
              z.object({ body: z.object({ stringValue: z.string() }) }),
            ),
          }),
        ),
      }),
    ),
  });
  try {
    for (const { entry, service } of [
      { entry: 'dist/index.js', service: 'neuton-api' },
      { entry: 'dist/worker.js', service: 'neuton-worker' },
    ]) {
      const event = 'process_started';
      capture.requests.length = 0;
      let stdout = '';
      let stderr = '';
      const signalPreload =
        'data:text/javascript,' +
        encodeURIComponent(
          "process.on('message', () => { process.emit('SIGTERM'); process.emit('SIGINT'); });",
        );
      const child = spawn(
        process.execPath,
        [
          '--enable-source-maps',
          '--import',
          './dist/telemetry/bootstrap.js',
          '--import',
          'data:text/javascript,process.env.NODE_ENV%3D%22production%22',
          '--import',
          signalPreload,
          entry,
        ],
        {
          cwd: ROOT_DIR,
          env: buildIsolatedChildEnv({
            PORT: apiPort,
            NODE_ENV: 'test',
            NEUTON_DEPLOYMENT_ENVIRONMENT: 'production',
            RENDER_GIT_COMMIT: FULL_RENDER_SHA,
            RENDER_INSTANCE_ID: SHARED_INSTANCE_ID,
            GRAFANA_LOG_URL: new URL('/legacy-loki', capture.url).href,
            SEND_LOCAL_LOGS: 'true',
            TELEMETRY_LOGS_ENABLED: 'true',
            TELEMETRY_TRACES_ENABLED: 'false',
            TELEMETRY_METRICS_ENABLED: 'false',
            TELEMETRY_LOGS_SCHEDULED_DELAY_MS: '25',
            TELEMETRY_EXPORT_TIMEOUT_MS: '2000',
            TELEMETRY_SHUTDOWN_TIMEOUT_MS: '300',
            TELEMETRY_OTLP_LOGS_ENDPOINT: new URL('/v1/logs', capture.url).href,
          }),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        },
      );
      const closed = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolveClose) =>
        child.once('close', (code, signal) => {
          resolveClose({ code, signal });
        }),
      );
      assert.ok(child.stdout && child.stderr);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      try {
        const deadline = performance.now() + 30_000;
        while (
          !capture.requests.some(({ rawBody }) => rawBody.includes(event))
        ) {
          assert.equal(
            child.exitCode,
            null,
            `${entry} stopped early: ${stderr}`,
          );
          assert.ok(
            performance.now() < deadline,
            `${entry} missed ${event}: ${stdout.slice(0, 1000)} ${stderr.slice(0, 1000)} (${capture.requests.length} requests)`,
          );
          await wait(20);
        }
        const stopping = performance.now();
        if (process.platform === 'win32') {
          child.send('shutdown');
        } else {
          child.kill('SIGTERM');
          child.kill('SIGINT');
        }
        const { code, signal } = await closed;
        assert.equal(
          code,
          0,
          `${entry}: ${String(signal)} ${stdout.slice(-1500)} ${stderr}`,
        );
        assert.ok(performance.now() - stopping < 5_000);
        const shutdownRecords = stdout
          .split(/\r?\n/)
          .filter((line) => line.includes('"event":"process_shutdown"'));
        assert.equal(shutdownRecords.length, 1);
        assert.match(shutdownRecords[0] ?? '', /"outcome":"success"/);
        assert.equal(
          capture.requests.filter(({ rawBody }) =>
            rawBody.includes('process_shutdown'),
          ).length,
          1,
        );
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
        await closed;
      }

      const consoleRecords = stdout
        .split(/\r?\n/)
        .flatMap((line) =>
          line.startsWith('{') && line.endsWith('}')
            ? [startupRecord.safeParse(JSON.parse(line))]
            : [],
        )
        .flatMap((result) =>
          result.success && result.data.event === event ? [result.data] : [],
        );
      const remoteRecords = capture.requests
        .flatMap(({ url, rawBody }) => {
          assert.equal(url, '/v1/logs');
          return records
            .parse(JSON.parse(rawBody))
            .resourceLogs.flatMap(({ resource, scopeLogs }) => {
              assert.equal(
                resource.attributes.find(({ key }) => key === 'service.name')
                  ?.value.stringValue,
                service,
              );
              return scopeLogs.flatMap(({ logRecords }) =>
                logRecords.map(({ body }) =>
                  startupRecord.parse(JSON.parse(body.stringValue)),
                ),
              );
            });
        })
        .filter((record) => record.event === event);
      assert.equal(consoleRecords.length, 1);
      assert.deepEqual(remoteRecords, consoleRecords);
      const [record] = consoleRecords;
      assert.ok(record);
      assert.equal(record.service, service);
      assert.equal(record.version, FULL_RENDER_SHA);
      assert.equal(record.instanceId, SHARED_INSTANCE_ID);
    }
  } finally {
    await capture.close();
  }
});
