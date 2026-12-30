import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { MIMEType } from 'node:util';
import type { Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { AppError, forbidden, tooLarge } from '../lib/errors.js';
import { apiLogger } from '../lib/logger/index.js';
import type { Logger } from '../lib/logger/types.js';
import { createHttpMetrics, SLOW_PROBE_MS } from '../telemetry/metrics.js';
import { classifyHttpOperation } from '../telemetry/sampling.js';
import { ApiExceptionFilter } from './exception-filter.js';
import { type HttpRequest, resolveTraceId } from './request-context.js';

const credentialRoute =
  /^\/api\/v1\/(?:auth\/(?:signup|signin|password\/add|google\/(?:start|complete))|profile\/password)\/?$/i;
const credentialBodyLimit = 32_768;
const isCredentialPost = (request: Pick<Request, 'method' | 'path'>) =>
  request.method === 'POST' && credentialRoute.test(request.path);

function supportsCredentialJson(request: HttpRequest) {
  const encoding =
    request.headers['content-encoding']?.toLowerCase() ?? 'identity';
  if (encoding !== 'identity' || !request.is('application/json')) return false;
  const contentType = request.headers['content-type'];
  if (!contentType) return false;
  const charset = new MIMEType(contentType).params.get('charset');
  return !charset || charset.toLowerCase() === 'utf-8';
}

async function rejectUnsupportedCredentialBody(request: HttpRequest) {
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (Buffer.isBuffer(chunk)) bytes += chunk.length;
    else if (typeof chunk === 'string') bytes += Buffer.byteLength(chunk);
    if (bytes > credentialBodyLimit) {
      request.resume();
      return tooLarge('Request body too large');
    }
  }
  return new AppError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    'Expected uncompressed UTF-8 JSON',
  );
}

export interface HttpOptions {
  origins: string[];
  bodyLimit: number;
  rateLimit: { max: number; windowMs: number };
  trustProxy?: string[];
  logger?: Logger;
  observe?: (event: Record<string, unknown>) => void;
}

export async function createHttpApplication(
  rootModule: Type,
  options: HttpOptions,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(rootModule, {
    rawBody: true,
    logger: false,
    abortOnError: false,
  });
  return configureHttpApplication(app, options);
}

export async function configureHttpApplication(
  app: NestExpressApplication,
  options: HttpOptions,
): Promise<NestExpressApplication> {
  const recordHttpMetrics = createHttpMetrics();
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? false);
  app.use((req: HttpRequest, res: Response, next: NextFunction) => {
    const started = performance.now();
    const operationClass = classifyHttpOperation(req.originalUrl);
    req.requestId = randomUUID();
    req.traceId = resolveTraceId(req.headers);
    req.log = (options.logger ?? apiLogger).child({
      requestId: req.requestId,
      traceId: req.traceId,
      entryPoint: 'http',
    });
    res.setHeader('X-Trace-Id', req.traceId);
    if (
      /^\/api\/v1\/(auth(?:\/|$)|session\/?$|profile\/password\/?$)/i.test(
        req.path,
      )
    ) {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.once('finish', () => {
      const elapsedMs = performance.now() - started;
      recordHttpMetrics(operationClass, res.statusCode, elapsedMs);
      const route: unknown = req.route;
      const path =
        route && typeof route === 'object' && 'path' in route
          ? route.path
          : undefined;
      const event = {
        event: 'http_request_completed',
        entryPoint: 'http',
        requestId: req.requestId,
        traceId: req.traceId,
        method: req.method,
        route: path ?? 'unmatched',
        statusCode: res.statusCode,
        durationMs: Math.round(elapsedMs),
      };
      if (
        operationClass !== 'probe' ||
        res.statusCode >= 300 ||
        elapsedMs >= SLOW_PROBE_MS
      ) {
        req.log.info(event, 'request completed');
      }
      options.observe?.(event);
    });
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
    }),
  );
  app.enableCors((request: HttpRequest, done) => {
    done(null, {
      origin: (origin, callback) => {
        if (!origin || options.origins.includes(origin)) {
          callback(null, true);
          return;
        }
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
          callback(forbidden('Origin not allowed'));
          return;
        }
        callback(new Error('Origin not allowed'));
      },
      credentials: true,
      exposedHeaders: ['Retry-After', 'X-Trace-Id'],
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    });
  });
  for (const path of [
    '/api/v1/auth/signup',
    '/api/v1/auth/password/add',
    '/api/v1/profile/password',
  ]) {
    app.use(
      path,
      rateLimit({
        windowMs: 60_000,
        limit: 12,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        handler: (_req, res) =>
          res.status(429).json({
            error: {
              code: 'RATE_LIMIT_EXCEEDED',
              message: 'Too many authentication attempts',
              traceId: res.getHeader('X-Trace-Id'),
            },
          }),
      }),
    );
  }
  app.use(
    rateLimit({
      windowMs: options.rateLimit.windowMs,
      limit: options.rateLimit.max,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, res) =>
        res.status(429).json({
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many requests',
            traceId: res.getHeader('X-Trace-Id'),
          },
        }),
    }),
  );
  app.use((req: HttpRequest, _res: Response, next: NextFunction) => {
    if (!isCredentialPost(req)) {
      next();
      return;
    }
    if (Number(req.headers['content-length']) > credentialBodyLimit) {
      req.resume();
      next(tooLarge('Request body too large'));
      return;
    }
    if (req.is('application/json') !== null && !supportsCredentialJson(req)) {
      void rejectUnsupportedCredentialBody(req).then(next, next);
      return;
    }
    next();
  });
  app.useBodyParser('json', {
    limit: credentialBodyLimit,
    inflate: false,
    type: (request) =>
      'path' in request &&
      typeof request.path === 'string' &&
      isCredentialPost({ path: request.path, method: request.method ?? '' }),
  });
  app.useBodyParser('json', { limit: options.bodyLimit });
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  return app;
}
