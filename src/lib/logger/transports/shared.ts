import { stdSerializers } from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'password',
  '*.password',
  '*.token',
];

export const REDACT_CENSOR = '[redacted]';

export const SERIALIZERS = {
  err: stdSerializers.err,
  req: (req: { method?: string; url?: string } | undefined) =>
    req ? { method: req.method, url: req.url } : undefined,
  res: (res: { statusCode?: number } | undefined) =>
    res ? { statusCode: res.statusCode } : undefined,
};
