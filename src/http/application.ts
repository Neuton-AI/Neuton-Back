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
import {
  httpMethodSchema,
  httpRouteSchema,
  syncStreamRouteSchema,
} from '../lib/logger/events.js';
import { apiLogger } from '../lib/logger/index.js';
import type { Logger } from '../lib/logger/types.js';
import {
  type ActionRateLimiter,
  createActionRateLimiter,
} from '../lib/rateLimiter.js';
import {
  createHttpMetrics,
  createStreamMetrics,
  SLOW_PROBE_MS,
} from '../telemetry/metrics.js';
import { classifyHttpOperation } from '../telemetry/sampling.js';
import { ApiExceptionFilter } from './exception-filter.js';
import {
  getMatchedRoute,
  type HttpCompletionEvent,
  type HttpRequest,
  initRequestCompletion,
  reasonForStatus,
  type StreamEvent,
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

function syncResponseOutcome(
  completion: HttpRequest['completion'],
  httpOutcome: HttpCompletionEvent['outcome'],
): HttpCompletionEvent['syncOutcome'] {
  if (httpOutcome === 'success') return completion.sync?.syncOutcome;
  if (
    completion.sync?.operation === 'sync.mutation' &&
    (httpOutcome === 'conflict' || httpOutcome === 'rejected')
  )
    return httpOutcome;
  return undefined;
}

function completionResult(
  completion: HttpRequest['completion'],
  httpOutcome: HttpCompletionEvent['outcome'],
  syncOutcome: HttpCompletionEvent['syncOutcome'],
  statusCode: number | undefined,
  matched: boolean,
): Pick<HttpCompletionEvent, 'outcome' | 'reason' | 'level'> {
  const streamEnd = completion.streamEnd;
  let outcome = httpOutcome;
  if (syncOutcome === 'reset' || syncOutcome === 'conflict')
    outcome = syncOutcome;
  if (
    streamEnd?.outcome === 'listener_lost' ||
    (streamEnd?.reason === 'dependency_unavailable' &&
      httpOutcome === 'success')
  )
    outcome = 'degraded';
  if (streamEnd?.outcome === 'access_revoked') outcome = 'rejected';
  if (streamEnd?.reason === 'unexpected_error') outcome = 'failure';
  const reason =
    streamEnd?.reason ??
    (syncOutcome === 'reset' ? completion.sync?.reason : undefined) ??
    completion.reason ??
    (httpOutcome === 'aborted'
      ? 'client_disconnected'
      : reasonForStatus(statusCode ?? 0, matched));
  let level: HttpCompletionEvent['level'] =
    outcome === 'success' ? 'info' : 'warn';
  if (
    (reason === 'unexpected_error' && statusCode !== undefined) ||
    (outcome === 'failure' && reason !== 'dependency_unavailable')
  )
    level = 'error';
  return {
    outcome,
    reason: syncOutcome === 'conflict' ? 'conflict' : reason,
    level,
  };
}

function streamTerminalOutcome(
  end: HttpRequest['completion']['streamEnd'],
  disconnected: boolean,
  endedDuringSetup: boolean,
): StreamEvent['outcome'] {
  if (end && end.outcome !== 'closed') return end.outcome;
  if (!end && disconnected) return 'client_disconnected';
  return endedDuringSetup ? 'open_failed' : 'closed';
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
  try {
    const charset = new MIMEType(contentType).params.get('charset');
    return !charset || charset.toLowerCase() === 'utf-8';
  } catch {
    return false;
  }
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
  authActionRateLimiter?: ActionRateLimiter;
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
  const recordStreamMetrics = createStreamMetrics();
  const logger = options.logger ?? apiLogger;
  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? false);
  app.use((req: HttpRequest, res: Response, next: NextFunction) => {
    const started = performance.now();
    const requestContext = context.active();
    const activeSpan = trace.getSpanContext(requestContext);
    const operationClass = classifyHttpOperation(req.originalUrl);
    const requestId = randomUUID();
    const method = httpMethodSchema.safeParse(req.method).data ?? 'OTHER';
    const streamRoute =
      operationClass === 'stream' && (method === 'GET' || method === 'HEAD')
        ? syncStreamRouteSchema.safeParse(
            req.path.toLowerCase().replace(/\/$/, ''),
          ).data
        : undefined;
    req.requestId = requestId;
    req.traceId =
      activeSpan && trace.isSpanContextValid(activeSpan)
        ? activeSpan.traceId
        : requestId;
    req.log = logger.child({ requestId, entryPoint: 'http' });
    const completion = initRequestCompletion(req);
    const syncRunHeader = req.headers['x-sync-run-id'];
    const providedSyncRunId =
      typeof syncRunHeader === 'string'
        ? syncRunIdSchema.safeParse(syncRunHeader).data
        : undefined;
    const requestIds = () => {
      const syncRunId =
        operationClass === 'sync' ||
        streamRoute === '/api/v1/sync/events' ||
        completion.sync !== undefined
          ? providedSyncRunId
          : undefined;
      const upload = completion.upload;
      const uploadId = upload
        ? syncRunIdSchema.safeParse(upload.uploadId).data
        : undefined;
      const receiptId =
        (upload?.receiptId
          ? syncRunIdSchema.safeParse(upload.receiptId).data
          : undefined) ?? completion.receiptId;
      const recipeId =
        (upload?.recipeId
          ? syncRunIdSchema.safeParse(upload.recipeId).data
          : undefined) ?? completion.recipeId;
      return {
        requestId,
        diagnosticId: requestId,
        ...(syncRunId && { syncRunId }),
        ...(completion.sync?.mutationId && {
          mutationId: completion.sync.mutationId,
        }),
        ...(completion.userId && { userId: completion.userId }),
        ...(completion.shopId && { shopId: completion.shopId }),
        ...(uploadId && { uploadId }),
        ...(receiptId && { receiptId }),
        ...(recipeId && { recipeId }),
      };
    };
    const emit = (event: HttpCompletionEvent | StreamEvent) => {
      const ids = requestIds();
      logger.event(event, ids);
      options.observe?.({ ...event, ...ids, entryPoint: 'http' });
    };
    let openedAt: number | undefined;
    const emitStream = (
      outcome: StreamEvent['outcome'],
      reason: StreamEvent['reason'],
      durationMs: number,
      setupFinished: boolean,
    ) => {
      const level =
        reason === 'unexpected_error' || outcome === 'listener_lost'
          ? 'error'
          : outcome === 'open_failed' ||
              outcome === 'access_revoked' ||
              reason === 'dependency_unavailable'
            ? 'warn'
            : 'info';
      const event: StreamEvent = {
        event: 'sync_stream_event',
        level,
        timestamp: new Date().toISOString(),
        operation: 'sync.stream',
        stage: setupFinished ? 'sync.stream.setup' : 'sync.stream.lifetime',
        route: streamRoute,
        outcome,
        reason,
        durationMs: Math.round(durationMs),
      };
      context.with(requestContext, () => {
        recordStreamMetrics(event);
        emit(event);
      });
    };
    if (streamRoute) {
      completion.streamOpened = () => {
        openedAt = performance.now();
        emitStream('opened', 'none', openedAt - started, true);
      };
    }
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

      const finishedAt = performance.now();
      const elapsedMs = finishedAt - started;
      const statusCode = res.headersSent ? res.statusCode : undefined;
      const httpOutcome = completionOutcome(statusCode, res.writableFinished);
      const matchedRoute = getMatchedRoute(req);
      const route =
        httpRouteSchema.safeParse(matchedRoute).data ??
        streamRoute ??
        'unmatched';
      const sync = completion.sync;
      const syncOutcome = syncResponseOutcome(completion, httpOutcome);
      const result = completionResult(
        completion,
        httpOutcome,
        syncOutcome,
        statusCode,
        matchedRoute !== undefined,
      );

      const upload = completion.upload;
      const uploadDegraded =
        upload?.dispatchOutcome === 'unavailable' && httpOutcome === 'success';
      const event: HttpCompletionEvent = {
        ...completion.diagnostics,
        event: 'http_request_completed',
        ...result,
        ...(uploadDegraded && {
          level: 'warn' as const,
          outcome: 'degraded' as const,
          reason: 'dependency_unavailable' as const,
        }),
        timestamp: new Date().toISOString(),
        operation: sync?.operation ?? 'http.request',
        method,
        route: completion.route ?? route,
        ...(statusCode !== undefined && { statusCode }),
        durationMs: Math.round(elapsedMs),
        ...(upload &&
          httpOutcome === 'success' && {
            queued: upload.queued,
            dispatchOutcome: upload.dispatchOutcome,
          }),
        ...(syncOutcome && { syncOutcome }),
        ...(sync?.pageCount !== undefined &&
          httpOutcome === 'success' && {
            pageCount: sync.pageCount,
            documentCount: sync.documentCount,
            hasMore: sync.hasMore,
          }),
      };
      context.with(requestContext, () => {
        recordHttpMetrics(
          operationClass,
          httpOutcome === 'aborted' ? undefined : statusCode,
          elapsedMs,
          event,
        );
        if (
          operationClass !== 'probe' ||
          result.outcome !== 'success' ||
          res.statusCode >= 300 ||
          elapsedMs >= SLOW_PROBE_MS
        ) {
          emit(event);
        }
      });
      if (streamRoute) {
        const endedDuringSetup = openedAt === undefined;
        const streamOutcome = streamTerminalOutcome(
          completion.streamEnd,
          httpOutcome === 'aborted',
          endedDuringSetup,
        );
        const streamReason =
          streamOutcome === 'closed' && result.reason === 'none'
            ? 'stream_closed'
            : result.reason;
        emitStream(
          streamOutcome,
          streamReason,
          finishedAt - (openedAt ?? started),
          endedDuringSetup,
        );
      }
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
  const authActionLimiter =
    options.authActionRateLimiter ??
    createActionRateLimiter({ namespace: 'auth-actions' });
  if (!options.authActionRateLimiter && authActionLimiter.onModuleDestroy) {
    const cleanup = authActionLimiter.onModuleDestroy;
    const originalClose = app.close.bind(app);
    app.close = async () => {
      try {
        await originalClose();
      } finally {
        cleanup();
      }
    };
  }
  for (const path of [
    '/api/v1/auth/signup',
    '/api/v1/auth/password/add',
    '/api/v1/profile/password',
  ] as const) {
    app.use(path, (req: HttpRequest, res: Response, next: NextFunction) => {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      void authActionLimiter
        .consume([{ key: `${path}:${clientIp}`, limit: 12, windowMs: 60_000 }])
        .then((result) => {
          if (result.allowed) {
            next();
            return;
          }
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
          sendRateLimit(req, res, 'Too many authentication attempts', path);
        }, next);
    });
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
