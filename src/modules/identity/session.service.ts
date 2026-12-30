import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  googleAttempts,
  preAuthContexts,
  userSessions,
  users,
} from '../../db/schema/index.js';
import { SessionStoreUnavailableError } from '../../lib/dbErrors.js';
import { AppError, notFound, unauthorized } from '../../lib/errors.js';
import { apiLogger } from '../../lib/logger/index.js';

const DAY_MS = 86_400_000;
const IDLE_MS = 7 * DAY_MS;
const ABSOLUTE_MS = 30 * DAY_MS;
const RETENTION_MS = 30 * DAY_MS;
const CLEANUP_BATCH_SIZE = 100;
const RENEWAL_MS = 300_000;
const CONTEXT_MS = 30 * 60_000;

type SessionAccount = Pick<typeof users.$inferSelect, 'id' | 'securityVersion'>;
type VerifiedPasswordAccount = SessionAccount & { passwordHash: string };
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type SessionRecord = Pick<
  typeof userSessions.$inferSelect,
  | 'id'
  | 'userId'
  | 'securityVersion'
  | 'signInMethod'
  | 'createdAt'
  | 'lastActivityAt'
  | 'idleExpiresAt'
  | 'absoluteExpiresAt'
>;

export function sessionMetadata(session: SessionRecord) {
  return {
    id: session.id,
    lastActivityAt: session.lastActivityAt.toISOString(),
    idleExpiresAt: session.idleExpiresAt.toISOString(),
    absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
    nextRenewalAt: new Date(
      session.lastActivityAt.getTime() + RENEWAL_MS,
    ).toISOString(),
  };
}

const sessionFields = {
  id: userSessions.id,
  userId: userSessions.userId,
  securityVersion: userSessions.securityVersion,
  signInMethod: userSessions.signInMethod,
  createdAt: userSessions.createdAt,
  lastActivityAt: userSessions.lastActivityAt,
  idleExpiresAt: userSessions.idleExpiresAt,
  absoluteExpiresAt: userSessions.absoluteExpiresAt,
};

export function digest(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

export const validSecret = (secret: string | undefined): boolean =>
  Boolean(secret && /^[A-Za-z0-9_-]{43}$/.test(secret));

function liveAt(now: Date) {
  return and(
    isNull(userSessions.revokedAt),
    gt(userSessions.idleExpiresAt, now),
    gt(userSessions.absoluteExpiresAt, now),
  );
}

export type SessionResolution =
  | { status: 'active'; session: SessionRecord & { email: string | null } }
  | { status: 'expired' | 'changed' | 'invalid' };

export class SessionService {
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private readonly db: Database;
  private readonly clock: (() => Date) | undefined;

  constructor(db: Database, clock?: () => Date) {
    this.db = db;
    this.clock = clock;
  }

  private now() {
    return this.clock?.() ?? new Date();
  }

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      void this.cleanup().catch(() => {
        apiLogger.warn(
          { event: 'session_cleanup_failed' },
          'Session cleanup failed',
        );
      });
    }, 60_000);
    this.cleanupTimer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.cleanupTimer);
  }

  async issue(
    account: VerifiedPasswordAccount,
    proofAt: Date,
    contextSecret?: string,
    platform = 'Unknown',
  ) {
    return this.transaction(async (tx) => {
      const context = await this.lockPasswordContext(tx, contextSecret);
      const [verified] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.id, account.id),
            eq(users.passwordHash, account.passwordHash),
            eq(users.securityVersion, account.securityVersion),
          ),
        )
        .for('update');
      if (!verified || proofAt.getTime() + IDLE_MS <= this.now().getTime())
        return null;
      await this.consumeContext(tx, context?.secretDigest);
      return this.insert(tx, account, proofAt, 'password', platform);
    });
  }

  async insert(
    tx: Transaction,
    account: SessionAccount,
    proofAt: Date,
    signInMethod: SessionRecord['signInMethod'],
    platform = 'Unknown',
  ) {
    const secret = randomBytes(32).toString('base64url');
    const [session] = await tx
      .insert(userSessions)
      .values({
        userId: account.id,
        securityVersion: account.securityVersion,
        signInMethod,
        deviceLabel: platform,
        secretDigest: digest(secret),
        createdAt: proofAt,
        lastActivityAt: proofAt,
        idleExpiresAt: new Date(proofAt.getTime() + IDLE_MS),
        absoluteExpiresAt: new Date(proofAt.getTime() + ABSOLUTE_MS),
      })
      .returning(sessionFields);
    if (!session) throw new Error('Session insert returned no row');
    return { secret, session };
  }

  async resolveDetailed(
    secret: string | undefined,
  ): Promise<SessionResolution> {
    if (!secret || !validSecret(secret)) return { status: 'invalid' };
    const now = this.now();
    return this.withStore(async () => {
      const [row] = await this.db
        .select({
          ...sessionFields,
          email: users.email,
          revokedAt: userSessions.revokedAt,
          userSecurityVersion: users.securityVersion,
        })
        .from(userSessions)
        .innerJoin(users, eq(users.id, userSessions.userId))
        .where(eq(userSessions.secretDigest, digest(secret)));
      if (!row) return { status: 'invalid' };
      if (
        row.revokedAt !== null ||
        row.securityVersion !== row.userSecurityVersion
      ) {
        return { status: 'changed' };
      }
      if (row.idleExpiresAt <= now || row.absoluteExpiresAt <= now) {
        return { status: 'expired' };
      }
      return {
        status: 'active',
        session: {
          id: row.id,
          userId: row.userId,
          securityVersion: row.securityVersion,
          signInMethod: row.signInMethod,
          createdAt: row.createdAt,
          lastActivityAt: row.lastActivityAt,
          idleExpiresAt: row.idleExpiresAt,
          absoluteExpiresAt: row.absoluteExpiresAt,
          email: row.email,
        },
      };
    });
  }

  async resolve(secret: string | undefined) {
    const result = await this.resolveDetailed(secret);
    return result.status === 'active' ? result.session : null;
  }

  async contextExists(secret: string | undefined): Promise<boolean> {
    if (!secret || !validSecret(secret)) return false;
    return this.withStore(async () => {
      const [context] = await this.db
        .select({ expiresAt: preAuthContexts.expiresAt })
        .from(preAuthContexts)
        .where(
          and(
            eq(preAuthContexts.secretDigest, digest(secret)),
            gt(preAuthContexts.expiresAt, this.now()),
          ),
        );
      return Boolean(context);
    });
  }

  async lockContext(tx: Transaction, secret: string | undefined) {
    if (!secret || !validSecret(secret)) return null;
    const [context] = await tx
      .select()
      .from(preAuthContexts)
      .where(eq(preAuthContexts.secretDigest, digest(secret)))
      .for('update');
    return context ?? null;
  }

  async lockPasswordContext(tx: Transaction, secret: string | undefined) {
    const context = await this.lockContext(tx, secret);
    if (secret && !context)
      throw new AppError(
        409,
        'AUTH_CONTEXT_CHANGED',
        'Your browser sign-in changed. Try again.',
      );
    return context;
  }

  async consumeContext(tx: Transaction, contextDigest?: string) {
    if (contextDigest)
      await tx
        .delete(preAuthContexts)
        .where(eq(preAuthContexts.secretDigest, contextDigest));
  }

  async createContext() {
    const secret = randomBytes(32).toString('base64url');
    const expires = new Date(this.now().getTime() + CONTEXT_MS);
    await this.withStore(() =>
      this.db
        .insert(preAuthContexts)
        .values({ secretDigest: digest(secret), expiresAt: expires }),
    );
    return { secret, expires };
  }

  async lockCurrent(
    tx: Transaction,
    session: SessionRecord,
    clock?: () => Promise<Date>,
  ) {
    const [account] = await tx
      .select({
        id: users.id,
        securityVersion: users.securityVersion,
        passwordHash: users.passwordHash,
        googleLinkRevision: users.googleLinkRevision,
      })
      .from(users)
      .where(eq(users.id, session.userId))
      .for('update');
    if (account?.securityVersion !== session.securityVersion)
      throw unauthorized();
    const now = clock ? await clock() : this.now();
    const [current] = await tx
      .select(sessionFields)
      .from(userSessions)
      .where(
        and(
          eq(userSessions.id, session.id),
          eq(userSessions.userId, session.userId),
          liveAt(now),
        ),
      )
      .for('update');
    if (!current) throw unauthorized();
    return { account, current, now };
  }

  async renew(session: SessionRecord) {
    return this.transaction(async (tx) => {
      const { current, now } = await this.lockCurrent(tx, session);
      if (now.getTime() - current.lastActivityAt.getTime() < RENEWAL_MS)
        return { session: current, extended: false };
      const idleExpiresAt = new Date(
        Math.min(now.getTime() + IDLE_MS, current.absoluteExpiresAt.getTime()),
      );
      const [renewed] = await tx
        .update(userSessions)
        .set({ lastActivityAt: now, idleExpiresAt })
        .where(eq(userSessions.id, current.id))
        .returning(sessionFields);
      if (!renewed) {
        throw new Error('Session renewal returned no row');
      }
      return { session: renewed, extended: true };
    });
  }

  async list(session: SessionRecord) {
    const rows = await this.withStore(() =>
      this.db
        .select({ ...sessionFields, deviceLabel: userSessions.deviceLabel })
        .from(userSessions)
        .innerJoin(users, eq(users.id, userSessions.userId))
        .where(
          and(
            eq(userSessions.userId, session.userId),
            eq(userSessions.securityVersion, users.securityVersion),
            liveAt(this.now()),
          ),
        )
        .orderBy(desc(userSessions.lastActivityAt)),
    );
    return rows.map((row) => ({
      ...sessionMetadata(row),
      deviceLabel: row.deviceLabel,
      createdAt: row.createdAt.toISOString(),
      current: row.id === session.id,
    }));
  }

  async revoke(session: SessionRecord, targetId: string) {
    return this.transaction(async (tx) => {
      const { now } = await this.lockCurrent(tx, session);
      const owned = and(
        eq(userSessions.id, targetId),
        eq(userSessions.userId, session.userId),
      );
      const [target] = await tx
        .select({ revokedAt: userSessions.revokedAt })
        .from(userSessions)
        .where(owned)
        .for('update');
      if (!target) throw notFound('Session not found');
      if (target.revokedAt) return false;
      await tx
        .update(userSessions)
        .set({ revokedAt: now, revocationReason: 'sign_out' })
        .where(owned);
      return true;
    });
  }

  async revokeAll(session: SessionRecord) {
    await this.transaction(async (tx) => {
      const { now } = await this.lockCurrent(tx, session);
      await this.advanceVersion(tx, session, now, 'sign_out_all');
    });
  }

  async revokeOtherGoogleSessions(
    tx: Transaction,
    current: SessionRecord,
    now: Date,
  ) {
    const revoked = await tx
      .update(userSessions)
      .set({ revokedAt: now, revocationReason: 'google_unlink' })
      .where(
        and(
          eq(userSessions.userId, current.userId),
          ne(userSessions.id, current.id),
          eq(userSessions.signInMethod, 'google'),
          isNull(userSessions.revokedAt),
        ),
      )
      .returning({ id: userSessions.id });
    return revoked.length;
  }

  async advanceVersion(
    tx: Transaction,
    session: SessionRecord,
    now: Date,
    reason: 'sign_out_all' | 'password_change',
    passwordHash?: string,
  ) {
    const securityVersion = session.securityVersion + 1;
    await tx
      .update(users)
      .set({ securityVersion, passwordHash })
      .where(eq(users.id, session.userId));
    await tx
      .update(userSessions)
      .set({ revokedAt: now, revocationReason: reason })
      .where(
        and(
          eq(userSessions.userId, session.userId),
          isNull(userSessions.revokedAt),
        ),
      );
    return securityVersion;
  }

  transaction<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.withStore(() => this.db.transaction(operation));
  }

  async cleanup() {
    const now = this.now();
    const retentionCutoff = new Date(now.getTime() - RETENTION_MS);
    const effectiveExpiry = sql`least(${userSessions.idleExpiresAt}, ${userSessions.absoluteExpiresAt}, ${userSessions.revokedAt})`;
    return this.withStore(() =>
      this.db.transaction(async (tx) => {
        const staleSessions = tx
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(lte(effectiveExpiry, retentionCutoff.toISOString()))
          .orderBy(effectiveExpiry, userSessions.id)
          .limit(CLEANUP_BATCH_SIZE)
          .for('update', { skipLocked: true });
        const staleContexts = tx
          .select({ digest: preAuthContexts.secretDigest })
          .from(preAuthContexts)
          .where(lte(preAuthContexts.expiresAt, now))
          .orderBy(preAuthContexts.expiresAt, preAuthContexts.secretDigest)
          .limit(CLEANUP_BATCH_SIZE)
          .for('update', { skipLocked: true });
        const staleAttempts = tx
          .select({ digest: googleAttempts.stateDigest })
          .from(googleAttempts)
          .where(
            lte(
              googleAttempts.expiresAt,
              this.clock ? now : sql`statement_timestamp()`,
            ),
          )
          .orderBy(googleAttempts.expiresAt, googleAttempts.stateDigest)
          .limit(CLEANUP_BATCH_SIZE)
          .for('update', { skipLocked: true });
        const removedSessions = await tx
          .delete(userSessions)
          .where(inArray(userSessions.id, staleSessions))
          .returning({ id: userSessions.id });
        const removedContexts = await tx
          .delete(preAuthContexts)
          .where(inArray(preAuthContexts.secretDigest, staleContexts))
          .returning({ digest: preAuthContexts.secretDigest });
        const removedAttempts = await tx
          .delete(googleAttempts)
          .where(inArray(googleAttempts.stateDigest, staleAttempts))
          .returning({ digest: googleAttempts.stateDigest });
        return {
          sessions: removedSessions.length,
          preAuthContexts: removedContexts.length,
          googleAttempts: removedAttempts.length,
        };
      }),
    );
  }

  async withStore<T>(operation: () => PromiseLike<T>): Promise<T> {
    const started = performance.now();
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new SessionStoreUnavailableError(
        error,
        Math.round(performance.now() - started),
      );
    }
  }
}
