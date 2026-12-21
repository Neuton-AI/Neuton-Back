import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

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

/** Treats unset or blank values as "not configured" so `.env` stubs stay valid. */
const emptyToUndefined = (schema: z.ZodString) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );

/** Percentage tolerance for passive ingredient conversion discrepancy tracking (default 15%). */
export const recipeConversionDiscrepancyPctSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.coerce.number().finite().positive().default(15),
);

/** Relative frontend path for Google account-link redirects (default `/settings/security`). */
export const googleLinkRedirectPathSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .refine(
      (value) =>
        value.startsWith('/') &&
        !value.startsWith('//') &&
        !value.includes('\\') &&
        !/[?#\s\u0000-\u001f\u007f]/.test(value),
      'Expected a relative path starting with / (not protocol-relative or absolute)',
    )
    .default('/settings/security'),
);

const paddlePriceId = emptyToUndefined(z.string().regex(/^pri_[a-z0-9]{26}$/, 'Expected a Paddle price ID'));
const paddlePriceKeys = [
  'PADDLE_SANDBOX_SOLO_PRICE_ID',
  'PADDLE_SANDBOX_TEAM_PRICE_ID',
  'PADDLE_LIVE_SOLO_PRICE_ID',
  'PADDLE_LIVE_TEAM_PRICE_ID',
] as const;

function windowMs(value: string): number {
  const match =
    /^\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?)?\s*$/i.exec(
      value,
    );
  if (!match) return NaN;
  const unit = match[2]?.toLowerCase() ?? 'ms';
  const multiplier =
    unit === 'ms' || unit.startsWith('millisecond')
      ? 1
      : unit.startsWith('s')
        ? 1000
        : unit.startsWith('m')
          ? 60000
          : 3600000;
  return Number(match[1]) * multiplier;
}
const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),

  SCRAPY_API_BASE_URL: z.string().url().default('http://localhost:3000'),
  SCRAPY_API_KEY: z.string().trim().min(1, 'SCRAPY_API_KEY is required'),
  SCRAPY_API_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(5000),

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

  GRAFANA_LOG_URL: z
    .string()
    .url()
    .default('http://localhost:9999/loki/api/v1/push'),
  /** Grafana Cloud Loki instance ID. When set, the transport uses Basic Auth. */
  GRAFANA_LOKI_USER: emptyToUndefined(z.string().trim()),
  /** Loki push token. Required in production and whenever SEND_LOCAL_LOGS is true. */
  GRAFANA_LOKI_TOKEN: emptyToUndefined(z.string()),
  /** In development/test, also ship logs to Loki alongside stdout. Ignored in production (Loki is always on). */
  SEND_LOCAL_LOGS: boolish.default(false),
  /** Stream label for the Loki `environment` label. Defaults from NODE_ENV. */
  LOG_ENV: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['development', 'staging', 'production']).optional(),
  ),
  /** Release identifier attached to every log line. Falls back to GIT_SHA, then `dev`. */
  APP_VERSION: emptyToUndefined(z.string()),
  /** Commit sha provided by CI; picked up when APP_VERSION is unset. */
  GIT_SHA: emptyToUndefined(z.string()),

  GEMINI_API_KEY: z.string().min(1, 'GEMINI_API_KEY is required'),

  /**
   * Vision models in fallback order. Comma separated; the first is the default
   * and each failure advances to the next one.
   */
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

  /** Origins allowed to call the API with credentials. Comma separated. */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://127.0.0.1:5173'),
  /** Presigned R2 upload lifetime in seconds. */
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** Hard cap on a single uploaded receipt document, in bytes. */
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 1024 * 1024),
  /** Global API rate limit (requests per window). */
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
  /** BullMQ concurrency for the receipt vision pipeline. */
  RECEIPT_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
  /** Percentage discrepancy threshold above which fresh Gemini estimates are logged against cached factors. */
  RECIPE_CONVERSION_DISCREPANCY_PCT: recipeConversionDiscrepancyPctSchema,
  /** Max time (ms) a single Gemini API call may take before aborting. */
  GEMINI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /** Max time (ms) a BullMQ job may hold a worker slot (lockDuration). 2.5 min per attempt. */
  JOB_LOCK_DURATION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2.5 * 60 * 1000),
  /** Max time (ms) a BullMQ job may run before being forcibly stalled. */
  JOB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2.5 * 60 * 1000),
  /** Max time (ms) a database query may run before timing out. */
  DB_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** Max time (ms) a receipt can spend in processing before being marked as failed. 5 min total (2 attempts x 2.5 min). */
  RECEIPT_PROCESSING_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  /** Circuit breaker: trip after this many consecutive Gemini failures across all jobs. */
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().int().positive().default(10),
  /** Circuit breaker: time (ms) to keep the circuit open before allowing a probe request. */
  CIRCUIT_BREAKER_RESET_MS: z.coerce.number().int().positive().default(60_000),
  /** Allow the queue to be used when Redis is unreachable (dev convenience). */
  QUEUE_OPTIONAL: boolish.default(false),
  BILLING_CHECKOUT_ENABLED: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    boolish.default(true),
  ),
  PADDLE_SANDBOX_SOLO_PRICE_ID: paddlePriceId,
  PADDLE_SANDBOX_TEAM_PRICE_ID: paddlePriceId,
  PADDLE_LIVE_SOLO_PRICE_ID: paddlePriceId,
  PADDLE_LIVE_TEAM_PRICE_ID: paddlePriceId,
  PADDLE_SANDBOX_WEBHOOK_SECRET: emptyToUndefined(z.string()),
  PADDLE_LIVE_WEBHOOK_SECRET: emptyToUndefined(z.string()),
  PADDLE_SANDBOX_API_KEY: emptyToUndefined(z.string().startsWith('pdl_sdbx_apikey_')),
  PADDLE_LIVE_API_KEY: emptyToUndefined(z.string().startsWith('pdl_live_apikey_')),
  PADDLE_CHECKOUT_ENVIRONMENT: emptyToUndefined(z.string()).pipe(z.enum(['sandbox', 'live']).optional()),
  PADDLE_SANDBOX_CLIENT_TOKEN: emptyToUndefined(z.string().startsWith('test_')),
  PADDLE_LIVE_CLIENT_TOKEN: emptyToUndefined(z.string().startsWith('live_')),
});

const parsed = envSchema.superRefine((settings, context) => {
  if (URL.canParse(settings.SCRAPY_API_BASE_URL)) {
    const scrapyUrl = new URL(settings.SCRAPY_API_BASE_URL);
    const localHttp = settings.NODE_ENV !== 'production' && scrapyUrl.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(scrapyUrl.hostname);
    if (scrapyUrl.username || scrapyUrl.password || (scrapyUrl.protocol !== 'https:' && !localHttp)) {
      context.addIssue({
        code: 'custom',
        path: ['SCRAPY_API_BASE_URL'],
        message: 'Expected HTTPS without credentials, or a localhost HTTP URL for development or tests',
      });
    }
  }
  if (settings.PADDLE_SANDBOX_WEBHOOK_SECRET && settings.PADDLE_SANDBOX_WEBHOOK_SECRET === settings.PADDLE_LIVE_WEBHOOK_SECRET) {
    context.addIssue({ code: 'custom', path: ['PADDLE_LIVE_WEBHOOK_SECRET'], message: 'Paddle webhook secrets must be distinct' });
  }
  const seenPrices = new Set<string>();
  for (const key of paddlePriceKeys) {
    const id = settings[key];
    if (!id) continue;
    if (seenPrices.has(id)) context.addIssue({ code: 'custom', path: [key], message: 'Paddle price IDs must be distinct' });
    seenPrices.add(id);
  }
  if ((settings.NODE_ENV === 'production' || settings.SEND_LOCAL_LOGS) && !settings.GRAFANA_LOKI_TOKEN) {
    context.addIssue({
      code: 'custom',
      path: ['GRAFANA_LOKI_TOKEN'],
      message: 'GRAFANA_LOKI_TOKEN is required in production and whenever SEND_LOCAL_LOGS is true',
    });
  }
  const origin = settings.APP_ORIGIN;
  if (!origin && settings.NODE_ENV !== 'production') return;
  const url = origin && URL.canParse(origin) ? new URL(origin) : null;
  const localHttp = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url?.origin === origin && (url?.protocol === 'https:' || (settings.NODE_ENV !== 'production' && localHttp))) {
    return;
  }
  context.addIssue({ code: 'custom', path: ['APP_ORIGIN'], message: 'Expected an exact HTTPS origin or an explicit localhost development origin' });
}).safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  • ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  // eslint-disable-next-line no-console
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

export const env = parsed.data;
export const sessionOrigin = env.APP_ORIGIN;

export type Env = typeof env;

export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';

export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
