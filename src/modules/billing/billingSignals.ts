import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';

const sampleLimit = 20;
const checkoutStuckAfterMs = 15 * 60_000;
type Queryable = Pick<Database, 'execute'>;
type SignalLog = {
  warn: (meta: Record<string, unknown>, message?: string) => void;
};
type CountRow = { count: number };
type StuckCheckout = { intentId: string; shopId: string };
type FailedEvent = {
  eventId: string;
  environment: 'sandbox' | 'live';
  attempts: number;
};
type AbandonedReservation = { documentId: string; shopId: string };

async function countRows(database: Queryable, query: ReturnType<typeof sql>) {
  const [row] = await database.execute<CountRow>(query);
  return row?.count ?? 0;
}

export async function reportBillingSignals(
  database: Queryable,
  log: SignalLog,
  now = new Date(),
) {
  const stuckBefore = new Date(
    now.getTime() - checkoutStuckAfterMs,
  ).toISOString();
  const instant = now.toISOString();
  const stuckCheckouts = await countRows(
    database,
    sql`
    SELECT count(*)::int AS count FROM paddle_checkout_intents
    WHERE closed_at IS NULL AND create_attempted_at <= ${stuckBefore}::timestamptz
  `,
  );
  const stuck = await database.execute<StuckCheckout>(sql`
    SELECT id AS "intentId", shop_id AS "shopId" FROM paddle_checkout_intents
    WHERE closed_at IS NULL AND create_attempted_at <= ${stuckBefore}::timestamptz
    ORDER BY create_attempted_at LIMIT ${sampleLimit}
  `);
  const failedEvents = await countRows(
    database,
    sql`
    SELECT count(*)::int AS count FROM paddle_event_inbox
    WHERE processed_at IS NULL AND attempts > 0
  `,
  );
  const failed = await database.execute<FailedEvent>(sql`
    SELECT event_id AS "eventId", environment, attempts FROM paddle_event_inbox
    WHERE processed_at IS NULL AND attempts > 0
    ORDER BY available_at LIMIT ${sampleLimit}
  `);
  const abandonedReservations = await countRows(
    database,
    sql`
    SELECT count(*)::int AS count FROM document_usage
    WHERE lease_until <= ${instant}::timestamptz
  `,
  );
  const abandoned = await database.execute<AbandonedReservation>(sql`
    SELECT document_id AS "documentId", shop_id AS "shopId" FROM document_usage
    WHERE lease_until <= ${instant}::timestamptz
    ORDER BY lease_until LIMIT ${sampleLimit}
  `);
  if (stuckCheckouts > 0) {
    log.warn(
      {
        event: 'billing_checkout_stuck',
        count: stuckCheckouts,
        intentIds: stuck.map((row) => row.intentId),
        shopIds: stuck.map((row) => row.shopId),
      },
      'checkout is stuck',
    );
  }
  if (failedEvents > 0) {
    log.warn(
      {
        event: 'billing_event_failed',
        count: failedEvents,
        eventIds: failed.map((row) => row.eventId),
        environments: failed.map((row) => row.environment),
      },
      'billing event is waiting to retry',
    );
  }
  if (abandonedReservations > 0) {
    log.warn(
      {
        event: 'billing_reservation_abandoned',
        count: abandonedReservations,
        documentIds: abandoned.map((row) => row.documentId),
        shopIds: abandoned.map((row) => row.shopId),
      },
      'quota reservation is past its lease',
    );
  }
  return {
    stuckCheckouts,
    failedEvents,
    abandonedReservations,
    stuckIntentIds: stuck.map((row) => row.intentId),
    failedEventIds: failed.map((row) => row.eventId),
    abandonedDocumentIds: abandoned.map((row) => row.documentId),
  };
}
