import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { MIMEType } from 'node:util';
import type { Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { context, trace } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { AppError, forbidden, tooLarge } from '../lib/errors.js';
import { httpMethodSchema, httpRouteSchema } from '../lib/logger/events.js';
import { apiLogger } from '../lib/logger/index.js';
import type { Logger } from '../lib/logger/types.js';
import { createHttpMetrics, SLOW_PROBE_MS } from '../telemetry/metrics.js';
import { classifyHttpOperation } from '../telemetry/sampling.js';
import { ApiExceptionFilter } from './exception-filter.js';
import {
  getMatchedRoute,
  type HttpCompletionEvent,
  type HttpRequest,
  initRequestCompletion,
  reasonForStatus,
  sendDiagnosticError,
} from './request-context.js';

const credentialRoute =
  /^\/api\/v1\/(?:auth\/(?:signup|signin|password\/add|google\/(?:start|complete))|profile\/password)\/?$/i;
const credentialBodyLimit = 32_768;
const isCredentialPost = (request: Pick<Request, 'method' | 'path'>) =>
  request.method === 'POST' && credentialRoute.test(request.path);

const syncRunIdSchema = z.uuid();

function completionOutcome(
  status: number | undefined,
  completed: boolean,
): HttpCompletionEvent['outcome'] {
  if (!completed || status === undefined) return 'aborted';
  if (status >= 500) return 'failure';
  if (status === 409) return 'conflict';
  return status >= 400 ? 'rejected' : 'success';
}

function sendRateLimit(
  request: Request & Partial<Pick<HttpRequest, 'requestId' | 'completion'>>,
  response: Response,
  message: string,
  route?: HttpCompletionEvent['route'],
) {
  const { requestId, completion } = request;
  if (!requestId || !completion) {
    throw new Error('Missing HTTP request context');
  }
  completion.route = route;
  completion.reason = 'rate_limited';
  completion.diagnostics = { errorCode: 'RATE_LIMIT_EXCEEDED' };
  sendDiagnosticError(requestId, response, {
    status: 429,
    code: 'RATE_LIMIT_EXCEEDED',
    message,
  });
}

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
  const logger = options.logger ?? apiLogger;
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? false);
  app.use((req: HttpRequest, res: Response, next: NextFunction) => {
    const started = performance.now();
    const requestContext = context.active();
    const activeSpan = trace.getSpanContext(requestContext);
    const operationClass = classifyHttpOperation(req.originalUrl);
    const requestId = randomUUID();
    const syncRunId =
      operationClass === 'sync' ||
      /^\/api\/v1\/sync\/events\/?$/i.test(req.path)
        ? syncRunIdSchema.safeParse(req.headers['x-sync-run-id']).data
        : undefined;
    req.requestId = requestId;
    req.traceId =
      activeSpan && trace.isSpanContextValid(activeSpan)
        ? activeSpan.traceId
        : requestId;
    req.log = logger.child({ requestId, entryPoint: 'http' });
    initRequestCompletion(req);
    if (
      /^\/api\/v1\/(auth(?:\/|$)|session\/?$|profile\/password\/?$)/i.test(
        req.path,
      )
    ) {
      res.setHeader('Cache-Control', 'no-store');
    }
    let recorded = false;
    const complete = () => {
      if (recorded) return;
      recorded = true;
      res.off('finish', complete);
      res.off('close', complete);

      const elapsedMs = performance.now() - started;
      const statusCode = res.headersSent ? res.statusCode : undefined;
      const outcome = completionOutcome(statusCode, res.writableFinished);
      const matchedRoute = getMatchedRoute(req);
      const route = httpRouteSchema.safeParse(matchedRoute).data ?? 'unmatched';
      const rejection = req.completion.reason;
      const reason =
        rejection ??
        (outcome === 'aborted'
          ? 'client_disconnected'
          : reasonForStatus(res.statusCode, matchedRoute !== undefined));
      let level: HttpCompletionEvent['level'] = 'info';
      if (outcome !== 'success') level = 'warn';
      if (
        (reason === 'unexpected_error' && statusCode !== undefined) ||
        (outcome === 'failure' && reason !== 'dependency_unavailable')
      ) {
        level = 'error';
      }

      const event: HttpCompletionEvent = {
        ...req.completion.diagnostics,
        event: 'http_request_completed',
        level,
        timestamp: new Date().toISOString(),
        operation: 'http.request',
        method: httpMethodSchema.safeParse(req.method).data ?? 'OTHER',
        route: req.completion.route ?? route,
        ...(statusCode !== undefined && { statusCode }),
        durationMs: Math.round(elapsedMs),
        outcome,
        reason,
      };
      const ids = {
        requestId,
        diagnosticId: requestId,
        ...(syncRunId && { syncRunId }),
        ...(req.completion.userId && { userId: req.completion.userId }),
        ...(req.completion.shopId && { shopId: req.completion.shopId }),
      };
      context.with(requestContext, () => {
        recordHttpMetrics(
          operationClass,
          outcome === 'aborted' ? undefined : statusCode,
          elapsedMs,
        );
        if (
          operationClass !== 'probe' ||
          outcome !== 'success' ||
          res.statusCode >= 300 ||
          elapsedMs >= SLOW_PROBE_MS
        ) {
          logger.event(event, ids);
        }
        options.observe?.({ ...event, ...ids, entryPoint: 'http' });
      });
    };
    res.once('finish', complete);
    res.once('close', complete);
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
          if (request.method === 'OPTIONS')
            request.completion.route = 'preflight';
          callback(null, true);
          return;
        }
        request.completion.reason = 'origin_denied';
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
          callback(forbidden('Origin not allowed'));
          return;
        }
        callback(new Error('Origin not allowed'));
      },
      credentials: true,
      exposedHeaders: ['Retry-After'],
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    });
  });
  for (const path of [
    '/api/v1/auth/signup',
    '/api/v1/auth/password/add',
    '/api/v1/profile/password',
  ] as const) {
    app.use(
      path,
      rateLimit({
        windowMs: 60_000,
        limit: 12,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        handler: (req, res) => {
          sendRateLimit(req, res, 'Too many authentication attempts', path);
        },
      }),
    );
  }
  app.use(
    rateLimit({
      windowMs: options.rateLimit.windowMs,
      limit: options.rateLimit.max,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (req, res) => {
        sendRateLimit(req, res, 'Too many requests');
      },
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
