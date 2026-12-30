import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import { urlSchema } from './lib/urlSchema.js';
import { resolveTelemetryExportConfig } from './telemetry/exporters.js';

if (process.env.NEUTON_SKIP_ENV_FILES !== '1') {
  loadDotenv();
}

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) =>
    typeof v === 'boolean'
      ? v
      : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()),
  );

const emptyToUndefined = (schema: z.ZodString) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );

export const recipeConversionDiscrepancyPctSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.coerce.number().positive().default(15),
);

export const googleLinkRedirectPathSchema = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z
    .string()
    .refine(
      (value) =>
        value.startsWith('/') &&
        !value.startsWith('//') &&
        !value.includes('\\') &&
        !/[?#\s]/.test(value) &&
        !Array.from(value).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        }),
      'Expected a relative path starting with / (not protocol-relative or absolute)',
    )
    .default('/settings/security'),
);

const paddlePriceId = emptyToUndefined(
  z.string().regex(/^pri_[a-z0-9]{26}$/, 'Expected a Paddle price ID'),
);
const paddlePriceKeys = [
  'PADDLE_SANDBOX_SOLO_PRICE_ID',
  'PADDLE_SANDBOX_TEAM_PRICE_ID',
  'PADDLE_LIVE_SOLO_PRICE_ID',
  'PADDLE_LIVE_TEAM_PRICE_ID',
] as const;

function windowMs(value: string): number {
  const trimmed = value.trim();
  const match = /^\d+\.?\d*/.exec(trimmed);
  if (!match) return NaN;
  const [amount] = match;
  if (amount.endsWith('.')) return NaN;
  const unit = trimmed.slice(amount.length).trim().toLowerCase();
  const units = new Map([
    ['', 1],
    ['ms', 1],
    ['millisecond', 1],
    ['milliseconds', 1],
    ['s', 1000],
    ['second', 1000],
    ['seconds', 1000],
    ['m', 60000],
    ['minute', 60000],
    ['minutes', 60000],
    ['h', 3600000],
    ['hour', 3600000],
    ['hours', 3600000],
  ]);
  const multiplier = units.get(unit);
  return multiplier === undefined ? NaN : Number(amount) * multiplier;
}
const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  SCRAPY_API_BASE_URL: urlSchema.default('http://localhost:3000'),
  SCRAPY_API_KEY: z.string().trim().min(1, 'SCRAPY_API_KEY is required'),
  SCRAPY_API_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .max(60_000)
    .default(5000),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DIRECT_DATABASE_URL: emptyToUndefined(z.string()),
  APP_ORIGIN: emptyToUndefined(z.string()),
  GOOGLE_CLIENT_ID: emptyToUndefined(z.string()),
  GOOGLE_CLIENT_SECRET: emptyToUndefined(z.string()),
  GOOGLE_REDIRECT_URI: emptyToUndefined(z.string()),
  GOOGLE_OAUTH_FLOW_KEY: emptyToUndefined(z.string()),
  GOOGLE_LINK_REDIRECT_PATH: googleLinkRedirectPathSchema,
  UPSTASH_REDIS_URL: z.string().min(1, 'UPSTASH_REDIS_URL is required'),
  AUTH_RATE_LIMIT_KEY_SECRET: emptyToUndefined(z.string().min(32)),

  R2_ACCOUNT_ID: z.string().min(1, 'R2_ACCOUNT_ID is required'),
  R2_ACCESS_KEY_ID: z.string().min(1, 'R2_ACCESS_KEY_ID is required'),
  R2_SECRET_ACCESS_KEY: z.string().min(1, 'R2_SECRET_ACCESS_KEY is required'),
  R2_BUCKET_NAME: z.string().min(1, 'R2_BUCKET_NAME is required'),

  GRAFANA_LOG_URL: urlSchema.default('http://localhost:9999/loki/api/v1/push'),
  GRAFANA_LOKI_USER: emptyToUndefined(z.string().trim()),
  GRAFANA_LOKI_TOKEN: emptyToUndefined(z.string()),
  SEND_LOCAL_LOGS: boolish.default(false),
  LOG_ENV: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['development', 'staging', 'production']).optional(),
  ),
  APP_VERSION: emptyToUndefined(z.string()),
  GIT_SHA: emptyToUndefined(z.string()),

  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),

  GEMINI_MODELS: z
    .string()
    .default(
      [
        'gemini-3-flash-preview',
        'gemma-4-26b-a4b-it',
        'gemma-4-31b-it',
        'gemini-3.1-flash-lite',
        'gemini-3.5-flash-lite',
        'gemini-3.6-flash',
        'gemini-3.8-flash',
        'gemini-4-hydrogen',
        'gemini-helium',
      ].join(','),
    ),

  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://127.0.0.1:5173'),
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 1024 * 1024),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_WINDOW: z
    .string()
    .default('1 minute')
    .refine(
      (value) => Number.isSafeInteger(windowMs(value)) && windowMs(value) > 0,
      'Invalid rate limit window',
    )
    .transform(windowMs),
  TRUST_PROXY: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  RECEIPT_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
  RECIPE_CONVERSION_DISCREPANCY_PCT: recipeConversionDiscrepancyPctSchema,
  EXTRACTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .default(20_000),
  JOB_LOCK_DURATION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2.5 * 60 * 1000),
  JOB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2.5 * 60 * 1000),
  DB_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RECEIPT_PROCESSING_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().positive().default(10),
  CIRCUIT_BREAKER_RESET_MS: z.coerce.number().int().positive().default(60_000),
  QUEUE_OPTIONAL: boolish.default(false),
  BILLING_CHECKOUT_ENABLED: z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim() === '' ? undefined : value,
    boolish.default(true),
  ),
  PADDLE_SANDBOX_SOLO_PRICE_ID: paddlePriceId,
  PADDLE_SANDBOX_TEAM_PRICE_ID: paddlePriceId,
  PADDLE_LIVE_SOLO_PRICE_ID: paddlePriceId,
  PADDLE_LIVE_TEAM_PRICE_ID: paddlePriceId,
  PADDLE_SANDBOX_WEBHOOK_SECRET: emptyToUndefined(z.string()),
  PADDLE_LIVE_WEBHOOK_SECRET: emptyToUndefined(z.string()),
  PADDLE_SANDBOX_API_KEY: emptyToUndefined(
    z.string().startsWith('pdl_sdbx_apikey_'),
  ),
  PADDLE_LIVE_API_KEY: emptyToUndefined(
    z.string().startsWith('pdl_live_apikey_'),
  ),
  PADDLE_CHECKOUT_ENVIRONMENT: emptyToUndefined(z.string()).pipe(
    z.enum(['sandbox', 'live']).optional(),
  ),
  PADDLE_SANDBOX_CLIENT_TOKEN: emptyToUndefined(z.string().startsWith('test_')),
  PADDLE_LIVE_CLIENT_TOKEN: emptyToUndefined(z.string().startsWith('live_')),
});

const parsed = envSchema
  .superRefine((settings, context) => {
    if (URL.canParse(settings.SCRAPY_API_BASE_URL)) {
      const scrapyUrl = new URL(settings.SCRAPY_API_BASE_URL);
      const localHttp =
        settings.NODE_ENV !== 'production' &&
        scrapyUrl.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(scrapyUrl.hostname);
      if (
        scrapyUrl.username ||
        scrapyUrl.password ||
        (scrapyUrl.protocol !== 'https:' && !localHttp)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['SCRAPY_API_BASE_URL'],
          message:
            'Expected HTTPS without credentials, or a localhost HTTP URL for development or tests',
        });
      }
    }
    if (
      settings.PADDLE_SANDBOX_WEBHOOK_SECRET &&
      settings.PADDLE_SANDBOX_WEBHOOK_SECRET ===
        settings.PADDLE_LIVE_WEBHOOK_SECRET
    ) {
      context.addIssue({
        code: 'custom',
        path: ['PADDLE_LIVE_WEBHOOK_SECRET'],
        message: 'Paddle webhook secrets must be distinct',
      });
    }
    const seenPrices = new Set<string>();
    for (const key of paddlePriceKeys) {
      const id = settings[key];
      if (!id) continue;
      if (seenPrices.has(id))
        context.addIssue({
          code: 'custom',
          path: [key],
          message: 'Paddle price IDs must be distinct',
        });
      seenPrices.add(id);
    }
  })
  .superRefine((settings, context) => {
    if (
      (settings.NODE_ENV === 'production' || settings.SEND_LOCAL_LOGS) &&
      !settings.GRAFANA_LOKI_TOKEN
    ) {
      context.addIssue({
        code: 'custom',
        path: ['GRAFANA_LOKI_TOKEN'],
        message:
          'GRAFANA_LOKI_TOKEN is required in production and whenever SEND_LOCAL_LOGS is true',
      });
    }
    const origin = settings.APP_ORIGIN;
    if (!origin && settings.NODE_ENV !== 'production') return;
    const url = origin && URL.canParse(origin) ? new URL(origin) : null;
    const localHttp =
      url?.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      url?.origin === origin &&
      (url?.protocol === 'https:' ||
        (settings.NODE_ENV !== 'production' && localHttp))
    ) {
      return;
    }
    context.addIssue({
      code: 'custom',
      path: ['APP_ORIGIN'],
      message:
        'Expected an exact HTTPS origin or an explicit localhost development origin',
    });
  })
  .safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  • ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

export const env = parsed.data;
export const telemetryExportConfig = resolveTelemetryExportConfig(process.env);
export const sessionOrigin = env.APP_ORIGIN;

export type Env = typeof env;

export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
