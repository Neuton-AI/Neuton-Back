import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { paddleEventInbox } from '../../db/schema/billing.js';

type InboxRow = typeof paddleEventInbox.$inferSelect;
type PaddleEnvironment = InboxRow['environment'];
type PaddleEvent = Pick<
  InboxRow,
  'environment' | 'eventId' | 'eventType' | 'occurredAt' | 'payload'
>;
type ClaimedEvent = PaddleEvent & { attempts: number; leaseToken: string };

export async function savePaddleEvent(
  db: Database,
  event: PaddleEvent,
): Promise<boolean> {
  const [inserted] = await db
    .insert(paddleEventInbox)
    .values(event)
    .onConflictDoNothing({
      target: [paddleEventInbox.environment, paddleEventInbox.eventId],
    })
    .returning({ eventId: paddleEventInbox.eventId });
  return Boolean(inserted);
}

export async function claimPaddleEvent(
  db: Database,
  environment: PaddleEnvironment,
  now: Date,
) {
  const timestamp = now.toISOString();
  const leaseUntil = new Date(now.getTime() + 60_000).toISOString();
  const [claim] = await db.execute<ClaimedEvent>(sql`
    WITH due AS (
      SELECT environment, event_id FROM paddle_event_inbox
      WHERE environment = ${environment} AND processed_at IS NULL AND available_at <= ${timestamp}::timestamptz
        AND (lease_until IS NULL OR lease_until <= ${timestamp}::timestamptz)
      ORDER BY available_at, received_at, event_id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE paddle_event_inbox AS inbox
    SET lease_token = ${randomUUID()}::uuid, lease_until = ${leaseUntil}::timestamptz, attempts = inbox.attempts + 1
    FROM due WHERE inbox.environment = due.environment AND inbox.event_id = due.event_id
    RETURNING inbox.environment, inbox.event_id AS "eventId", inbox.event_type AS "eventType",
      to_char(inbox.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
      inbox.payload, inbox.attempts, inbox.lease_token AS "leaseToken"
  `);
  return claim;
}

export async function settlePaddleEvent(
  db: Pick<Database, 'update'>,
  event: ClaimedEvent,
  now: Date,
  outcome: 'processed' | 'retry',
) {
  const retryDelay = Math.min(60 * 60_000, 5000 * 2 ** (event.attempts - 1));
  const [settled] = await db
    .update(paddleEventInbox)
    .set({
      leaseToken: null,
      leaseUntil: null,
      ...(outcome === 'processed'
        ? { processedAt: now }
        : { availableAt: new Date(now.getTime() + retryDelay) }),
    })
    .where(
      and(
        eq(paddleEventInbox.environment, event.environment),
        eq(paddleEventInbox.eventId, event.eventId),
        eq(paddleEventInbox.leaseToken, event.leaseToken),
        gt(paddleEventInbox.leaseUntil, now),
        isNull(paddleEventInbox.processedAt),
      ),
    )
    .returning({ eventId: paddleEventInbox.eventId });
  return Boolean(settled);
}
