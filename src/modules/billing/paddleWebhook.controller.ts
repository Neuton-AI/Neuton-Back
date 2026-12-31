import { isUtf8 } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Controller,
  HttpCode,
  Param,
  Post,
  type RawBodyRequest,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { db } from '../../db/client.js';
import { env } from '../../env.js';
import { dateTimeSchema } from '../../lib/dateTimeSchema.js';
import {
  AppError,
  badRequest,
  notFound,
  unauthorized,
} from '../../lib/errors.js';
import { apiLogger } from '../../lib/logger/index.js';
import { savePaddleEvent } from './paddleInbox.js';

const paddleEvent = z.object({
  event_id: z.string().regex(/^evt_[a-z0-9]{26}$/),
  event_type: z
    .string()
    .max(120)
    .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  occurred_at: dateTimeSchema({ offset: true }),
  data: z.record(z.string(), z.unknown()),
});

function validSignature(raw: Buffer, header: string, secret: string) {
  const parts = header.split(';').map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith('ts='));
  const timestamp = timestamps[0]?.slice(3);
  if (timestamps.length !== 1 || !timestamp || !/^\d{1,12}$/.test(timestamp))
    return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 5)
    return false;

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}:`)
    .update(raw)
    .digest();
  return parts.some(
    (part) =>
      /^h1=[a-f0-9]{64}$/i.test(part) &&
      timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')),
  );
}

@Controller('api/v1/billing/webhooks/paddle')
export class PaddleWebhookController {
  @Post(':environment')
  @HttpCode(200)
  async receive(
    @Param('environment') environment: string,
    @Req() request: RawBodyRequest<Request>,
  ) {
    const startedAt = performance.now();
    if (environment !== 'sandbox' && environment !== 'live') throw notFound();
    const secret =
      environment === 'sandbox'
        ? env.PADDLE_SANDBOX_WEBHOOK_SECRET
        : env.PADDLE_LIVE_WEBHOOK_SECRET;
    if (!secret) throw notFound();

    const encoding =
      request.get('Content-Encoding')?.toLowerCase() ?? 'identity';
    const raw = request.rawBody;
    if (
      !request.is('application/json') ||
      encoding !== 'identity' ||
      !raw ||
      !isUtf8(raw)
    ) {
      throw new AppError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Expected uncompressed UTF-8 JSON',
      );
    }
    if (!validSignature(raw, request.get('Paddle-Signature') ?? '', secret)) {
      apiLogger.event({
        event: 'billing_event_processed',
        timestamp: new Date().toISOString(),
        level: 'warn',
        operation: 'billing.webhook',
        billingMode: environment,
        stage: 'ingress',
        outcome: 'failed',
        reason: 'invalid_signature',
        durationMs: Math.max(0, performance.now() - startedAt),
      });
      throw unauthorized('Invalid Paddle signature');
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('Invalid Paddle event');
    }
    const event = paddleEvent.safeParse(body);
    if (!event.success) throw badRequest('Invalid Paddle event');
    const inserted = await savePaddleEvent(db, {
      environment,
      eventId: event.data.event_id,
      eventType: event.data.event_type,
      occurredAt: event.data.occurred_at,
      payload: event.data.data,
    });
    apiLogger.event(
      {
        event: 'billing_event_processed',
        timestamp: new Date().toISOString(),
        level: 'info',
        operation: 'billing.webhook',
        billingMode: environment,
        stage: 'ingress',
        outcome: inserted ? 'accepted' : 'duplicate',
        reason: inserted ? 'none' : 'duplicate',
        durationMs: Math.max(0, performance.now() - startedAt),
      },
      { billingEventId: event.data.event_id },
    );
  }
}
