import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { SHOP_ROLES } from '../../db/schema/enums.js';
import {
  shopBilling,
  shopInvitations,
  shopMembers,
  shops,
  users,
} from '../../db/schema/index.js';
import { INVITABLE_SHOP_ROLES } from '../../db/schema/shop-invitations.js';
import { recordAudit } from '../../lib/audit.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import {
  type ActionRateLimiter,
  TEAM_INVITE_LIMITER,
} from '../../lib/rateLimiter.js';
import {
  hasShopPermission,
  requireShopPermission,
  type ShopPermission,
} from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type { SessionActor } from '../identity/session.guard.js';
import { invitationEventChannel, SyncEvents } from '../sync/sync-events.js';
import type {
  OutgoingShopInvitation,
  SendShopInvitation,
  ShopTeamMember,
  ShopTeamRole,
} from './shop-team.contracts.js';
import { SHOPS_DATABASE } from './shops.persistence.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type RecipientDecision = 'accepted' | 'declined';
const TEAM_INVITE_USER_LIMIT = 10;
const TEAM_INVITE_USER_WINDOW_MS = 15 * 60_000;
const TEAM_INVITE_SHOP_LIMIT = 20;
const TEAM_INVITE_SHOP_WINDOW_MS = 60 * 60_000;

const invitationColumns = {
  id: shopInvitations.id,
  recipientId: shopInvitations.recipientId,
  offeredRole: shopInvitations.offeredRole,
  createdAt: shopInvitations.createdAt,
};

function mapOutgoing(
  row: Omit<OutgoingShopInvitation, 'createdAt'> & { createdAt: Date },
): OutgoingShopInvitation {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

function lockShop(tx: Transaction, shopId: string) {
  return tx
    .select({ id: shops.id })
    .from(shops)
    .where(eq(shops.id, shopId))
    .for('no key update');
}

async function lockActingMembership(tx: Transaction, actor: ActorContext) {
  const [shop] = await lockShop(tx, actor.shop.id);
  if (!shop) throw notFound('Shop not found');
  const [membership] = await tx
    .select({ id: shopMembers.id, role: shopMembers.role })
    .from(shopMembers)
    .where(
      and(
        eq(shopMembers.shopId, shop.id),
        eq(shopMembers.userId, actor.user.id),
      ),
    )
    .for('share');
  if (!membership) throw forbidden();
  return membership;
}

function requireAnyTeamPermission(
  role: ActorContext['role'],
  ...permissions: ShopPermission[]
) {
  if (!permissions.some((permission) => hasShopPermission(role, permission)))
    throw forbidden();
}

async function lockManagedMember(
  tx: Transaction,
  shopId: string,
  membershipId: string,
) {
  const [member] = await tx
    .select({
      id: shopMembers.id,
      userId: shopMembers.userId,
      role: shopMembers.role,
    })
    .from(shopMembers)
    .where(
      and(
        eq(shopMembers.id, membershipId),
        eq(shopMembers.shopId, shopId),
        inArray(shopMembers.role, [...INVITABLE_SHOP_ROLES]),
      ),
    )
    .for('update');
  if (!member) throw notFound('Team member not found');
  return member;
}

async function resolvePending(
  tx: Transaction,
  scope: { invitationId: string; shopId: string; recipientId?: string },
  status: RecipientDecision | 'canceled',
) {
  const scopedInvite = and(
    eq(shopInvitations.id, scope.invitationId),
    eq(shopInvitations.shopId, scope.shopId),
    scope.recipientId === undefined
      ? undefined
      : eq(shopInvitations.recipientId, scope.recipientId),
  );
  const [resolved] = await tx
    .update(shopInvitations)
    .set({ status, resolvedAt: sql`now()` })
    .where(and(scopedInvite, eq(shopInvitations.status, 'pending')))
    .returning({ offeredRole: shopInvitations.offeredRole });
  if (resolved) return resolved;
  const [existing] = await tx
    .select({ id: shopInvitations.id })
    .from(shopInvitations)
    .where(scopedInvite);
  if (!existing) throw notFound('Invitation not found');
  throw conflict('This invitation is no longer pending');
}

@Injectable()
export class ShopTeamService {
  private readonly database: Database;
  private readonly events: SyncEvents;
  private readonly inviteLimiter: ActionRateLimiter;

  constructor(
    @Inject(SHOPS_DATABASE) database: Database,
    @Inject(SyncEvents) events: SyncEvents,
    @Inject(TEAM_INVITE_LIMITER) inviteLimiter: ActionRateLimiter,
  ) {
    this.database = database;
    this.events = events;
    this.inviteLimiter = inviteLimiter;
  }

  async roster(actor: ActorContext): Promise<{ members: ShopTeamMember[] }> {
    requireShopPermission(actor, 'team.view');
    const members = await this.database
      .select({
        id: shopMembers.id,
        fullName: users.fullName,
        email: users.email,
        role: shopMembers.role,
      })
      .from(shopMembers)
      .innerJoin(users, eq(users.id, shopMembers.userId))
      .where(
        and(
          eq(shopMembers.shopId, actor.shop.id),
          inArray(shopMembers.role, [...SHOP_ROLES]),
        ),
      )
      .orderBy(
        desc(eq(shopMembers.role, 'owner')),
        shopMembers.role,
        users.email,
      );
    return { members };
  }

  async changeRole(
    actor: ActorContext,
    membershipId: string,
    role: ShopTeamRole,
  ) {
    await this.database.transaction(async (tx) => {
      const actingMembership = await lockActingMembership(tx, actor);
      requireAnyTeamPermission(
        actingMembership.role,
        'team.promote_member',
        'team.demote_admin',
      );
      const member = await lockManagedMember(tx, actor.shop.id, membershipId);
      requireShopPermission(
        actingMembership,
        member.role === 'member' ? 'team.promote_member' : 'team.demote_admin',
      );
      if (member.role === role) return;

      await tx
        .update(shopMembers)
        .set({ role })
        .where(eq(shopMembers.id, member.id));
      await recordAudit(
        {
          shopId: actor.shop.id,
          userId: actor.user.id,
          eventType: 'SHOP_MEMBER_ROLE_CHANGED',
          resourceId: member.id,
          ipAddress: actor.ipAddress,
          metadata: {
            memberUserId: member.userId,
            previousRole: member.role,
            role,
          },
        },
        tx,
      );
    });
  }

  async removeMember(actor: ActorContext, membershipId: string) {
    await this.database.transaction(async (tx) => {
      const actingMembership = await lockActingMembership(tx, actor);
      requireAnyTeamPermission(
        actingMembership.role,
        'team.remove_member',
        'team.remove_admin',
      );
      const member = await lockManagedMember(tx, actor.shop.id, membershipId);
      requireShopPermission(
        actingMembership,
        member.role === 'member' ? 'team.remove_member' : 'team.remove_admin',
      );
      await tx.delete(shopMembers).where(eq(shopMembers.id, member.id));
      await recordAudit(
        {
          shopId: actor.shop.id,
          userId: actor.user.id,
          eventType: 'SHOP_MEMBER_REMOVED',
          resourceId: member.id,
          ipAddress: actor.ipAddress,
          metadata: { memberUserId: member.userId, previousRole: member.role },
        },
        tx,
      );
    });
    this.events.changed(actor.shop.id);
  }

  async leaveShop(actor: ActorContext): Promise<void> {
    await this.database.transaction(async (tx) => {
      const actingMembership = await lockActingMembership(tx, actor);
      if (actingMembership.role === 'owner') {
        throw forbidden('Shop owners cannot leave their shop.');
      }
      await tx
        .delete(shopMembers)
        .where(eq(shopMembers.id, actingMembership.id));
      await recordAudit(
        {
          shopId: actor.shop.id,
          userId: actor.user.id,
          eventType: 'SHOP_MEMBER_LEFT',
          resourceId: actingMembership.id,
          ipAddress: actor.ipAddress,
          metadata: {
            memberUserId: actor.user.id,
            previousRole: actingMembership.role,
          },
        },
        tx,
      );
    });
    this.events.changed(actor.shop.id);
  }

  async outgoing(actor: ActorContext) {
    requireShopPermission(actor, 'team.view_invitations');
    const rows = await this.database
      .select({
        ...invitationColumns,
        email: users.email,
      })
      .from(shopInvitations)
      .innerJoin(users, eq(users.id, shopInvitations.recipientId))
      .where(
        and(
          eq(shopInvitations.shopId, actor.shop.id),
          eq(shopInvitations.status, 'pending'),
        ),
      )
      .orderBy(desc(shopInvitations.createdAt), desc(shopInvitations.id));
    return {
      invitations: rows.map((row) => mapOutgoing({ ...row, fullName: null })),
    };
  }

  async send(actor: ActorContext, input: SendShopInvitation) {
    const shopId = actor.shop.id;
    requireShopPermission(
      actor,
      input.offeredRole === 'admin'
        ? 'team.invite_admin'
        : 'team.invite_member',
    );
    const limitResult = await this.inviteLimiter.consume([
      {
        key: `user:${actor.user.id}`,
        limit: TEAM_INVITE_USER_LIMIT,
        windowMs: TEAM_INVITE_USER_WINDOW_MS,
      },
      {
        key: `shop:${shopId}`,
        limit: TEAM_INVITE_SHOP_LIMIT,
        windowMs: TEAM_INVITE_SHOP_WINDOW_MS,
      },
    ]);
    if (!limitResult.allowed) {
      throw new AppError(
        429,
        'RATE_LIMIT_EXCEEDED',
        'Too many invitation attempts. Try again later.',
        { retryAfterSeconds: limitResult.retryAfterSeconds },
      );
    }
    return this.database.transaction(async (tx) => {
      const actingMembership = await lockActingMembership(tx, actor);
      requireShopPermission(
        actingMembership,
        input.offeredRole === 'admin'
          ? 'team.invite_admin'
          : 'team.invite_member',
      );
      const [entitlement] = await tx
        .select({ shopId: shopBilling.shopId })
        .from(shopBilling)
        .where(
          and(
            eq(shopBilling.shopId, shopId),
            eq(shopBilling.plan, 'team'),
            or(
              isNull(shopBilling.accessUntil),
              gt(shopBilling.accessUntil, sql`now()`),
            ),
          ),
        )
        .limit(1);
      if (!entitlement) {
        throw new AppError(
          403,
          'TEAM_PLAN_REQUIRED',
          'Upgrade to the Team plan to invite teammates.',
        );
      }

      const [recipient] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.email, input.email))
        .for('key share');
      if (!recipient) throw notFound('Recipient account not found');
      const [membership] = await tx
        .select({ id: shopMembers.id })
        .from(shopMembers)
        .where(
          and(
            eq(shopMembers.shopId, shopId),
            eq(shopMembers.userId, recipient.id),
          ),
        );
      if (membership)
        throw conflict('This account is already on the shop team');

      const [invite] = await tx
        .insert(shopInvitations)
        .values({
          shopId,
          recipientId: recipient.id,
          offeredRole: input.offeredRole,
        })
        .onConflictDoNothing({
          target: [shopInvitations.shopId, shopInvitations.recipientId],
          where: sql`status = 'pending'`,
        })
        .returning(invitationColumns);
      if (!invite)
        throw conflict('This account already has a pending invitation');
      await tx.execute(
        sql`select pg_notify(${invitationEventChannel}, ${recipient.id})`,
      );
      return {
        invitation: mapOutgoing({
          ...invite,
          fullName: null,
          email: recipient.email,
        }),
      };
    });
  }

  async incoming(recipientId: string) {
    const rows = await this.database
      .select({
        id: shopInvitations.id,
        shopId: shopInvitations.shopId,
        shopName: shops.name,
        offeredRole: shopInvitations.offeredRole,
        createdAt: shopInvitations.createdAt,
        readAt: shopInvitations.readAt,
      })
      .from(shopInvitations)
      .innerJoin(shops, eq(shops.id, shopInvitations.shopId))
      .where(
        and(
          eq(shopInvitations.recipientId, recipientId),
          eq(shopInvitations.status, 'pending'),
        ),
      )
      .orderBy(desc(shopInvitations.createdAt), desc(shopInvitations.id));
    return {
      invitations: rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        readAt: row.readAt?.toISOString() ?? null,
      })),
    };
  }

  async cancel(actor: ActorContext, invitationId: string) {
    await this.database.transaction(async (tx) => {
      const actingMembership = await lockActingMembership(tx, actor);
      requireAnyTeamPermission(
        actingMembership.role,
        'team.cancel_member_invitation',
        'team.cancel_admin_invitation',
      );
      const shopId = actor.shop.id;
      const [invitation] = await tx
        .select({ offeredRole: shopInvitations.offeredRole })
        .from(shopInvitations)
        .where(
          and(
            eq(shopInvitations.id, invitationId),
            eq(shopInvitations.shopId, shopId),
          ),
        );
      if (!invitation) throw notFound('Invitation not found');
      requireShopPermission(
        actingMembership,
        invitation.offeredRole === 'admin'
          ? 'team.cancel_admin_invitation'
          : 'team.cancel_member_invitation',
      );
      await resolvePending(tx, { invitationId, shopId }, 'canceled');
    });
  }

  async markRead(recipientId: string, invitationIds: string[]) {
    await this.database
      .update(shopInvitations)
      .set({ readAt: sql`now()` })
      .where(
        and(
          eq(shopInvitations.recipientId, recipientId),
          eq(shopInvitations.status, 'pending'),
          isNull(shopInvitations.readAt),
          inArray(shopInvitations.id, invitationIds),
        ),
      );
  }

  async respond(
    actor: SessionActor,
    invitationId: string,
    decision: RecipientDecision,
  ) {
    const recipientId = actor.user.id;
    return this.database.transaction(async (tx) => {
      const [invite] = await tx
        .select({ shopId: shopInvitations.shopId })
        .from(shopInvitations)
        .where(
          and(
            eq(shopInvitations.id, invitationId),
            eq(shopInvitations.recipientId, recipientId),
          ),
        );
      if (!invite) throw notFound('Invitation not found');

      const { shopId } = invite;
      const [shop] = await lockShop(tx, shopId);
      if (!shop) throw notFound('Invitation not found');
      const [recipient] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, recipientId))
        .for('key share');
      if (!recipient) throw notFound('Invitation not found');
      const { offeredRole } = await resolvePending(
        tx,
        { invitationId, shopId, recipientId },
        decision,
      );
      if (decision === 'declined') return;

      const [membership] = await tx
        .insert(shopMembers)
        .values({ shopId, userId: recipientId, role: offeredRole })
        .onConflictDoNothing({
          target: [shopMembers.shopId, shopMembers.userId],
        })
        .returning({ id: shopMembers.id });
      if (!membership)
        throw conflict('This account is already on the shop team');
      await recordAudit(
        {
          shopId,
          userId: recipientId,
          eventType: 'SHOP_INVITATION_ACCEPTED',
          resourceId: membership.id,
          ipAddress: actor.ipAddress,
          metadata: { invitationId, role: offeredRole },
        },
        tx,
      );
      return { membership: { shopId, role: offeredRole } };
    });
  }
}
