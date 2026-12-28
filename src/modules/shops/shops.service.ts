import { Inject, Injectable, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { type AuditEvent, recordAudit } from '../../lib/audit.js';
import {
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from '../../lib/errors.js';
import { uploadPolicy } from '../../lib/uploadPolicy.js';
import { AuthService } from '../identity/auth.service.js';
import {
  getShopPermissions,
  requireShopPermission,
} from '../identity/authorization.js';
import type { ActorContext } from '../identity/contracts.js';
import type { SessionActor } from '../identity/session.guard.js';
import { sessionMetadata } from '../identity/session.service.js';
import { SyncEvents } from '../sync/sync-events.js';
import type {
  createShopSchema,
  deleteShopSchema,
  passwordSchema,
  SessionMembershipDto,
  shopSettingsSchema,
  updateProfileSchema,
} from './contracts.js';
import { shopNameMatches } from './contracts.js';
import { deleteOwnedShop } from './shop-deletion.persistence.js';
import { ShopsPersistence } from './shops.persistence.js';
export const SHOPS_AUDIT = Symbol('SHOPS_AUDIT');
@Injectable()
export class ShopsService {
  private readonly persistence: ShopsPersistence;
  private readonly auth: AuthService;
  private readonly writeAudit: typeof recordAudit;
  private readonly events: SyncEvents;

  constructor(
    @Inject(ShopsPersistence) persistence: ShopsPersistence,
    @Inject(AuthService) auth: AuthService,
    @Optional()
    @Inject(SHOPS_AUDIT)
    writeAudit: typeof recordAudit = recordAudit,
    @Inject(SyncEvents) events: SyncEvents,
  ) {
    this.persistence = persistence;
    this.auth = auth;
    this.writeAudit = writeAudit;
    this.events = events;
  }
  async session(actor: SessionActor) {
    const [memberships, methods] = await Promise.all([
      this.persistence.memberships(actor.user.id),
      this.auth.signInMethods(actor.user.id),
    ]);
    const sessionMemberships: SessionMembershipDto[] = memberships.map(
      ({ shop, role }) => {
        const permissions = getShopPermissions(role);
        const { id, name, currency, timezone, deliveryBaseFee } = shop;
        return {
          role,
          permissions,
          shop: permissions.includes('settings.view')
            ? shop
            : { id, name, currency, timezone, deliveryBaseFee },
        };
      },
    );
    return {
      user: actor.user,
      memberships: sessionMemberships,
      uploadPolicy,
      session: actor.session && sessionMetadata(actor.session),
      ...methods,
    };
  }
  private async audit(
    actor: SessionActor,
    shopId: string,
    eventType: AuditEvent,
    metadata: Record<string, unknown>,
  ) {
    try {
      await this.writeAudit({
        shopId,
        userId: actor.user.id,
        eventType,
        resourceId: shopId,
        ipAddress: actor.ipAddress,
        metadata,
      });
    } catch {
      actor.log.error(
        { event: 'shop_audit_failed', eventType },
        'audit write failed',
      );
    }
    actor.log.info(
      { event: eventType.toLowerCase(), shopId },
      'shop operation committed',
    );
  }
  async remove(
    actor: SessionActor,
    shopId: string,
    body: z.infer<typeof deleteShopSchema>,
  ) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        shopId,
      )
    ) {
      throw notFound('Shop not found');
    }
    const membership = await this.persistence.membership(actor.user.id, shopId);
    if (!membership) throw notFound('Shop not found');
    if (membership.role !== 'owner') {
      throw forbidden('Only the shop owner can delete this shop');
    }
    if (!shopNameMatches(membership.shop.name, body.name)) {
      actor.log.info(
        { event: 'shop_delete_rejected', shopId, result: 'mismatch' },
        'shop delete rejected',
      );
      throw conflict('The shop name does not match.');
    }
    await deleteOwnedShop(this.persistence.database, {
      shopId,
      userId: actor.user.id,
      name: body.name,
      traceId: actor.traceId,
    });
    this.events.removed(shopId);
    actor.log.info(
      { event: 'shop_deleted', shopId, userId: actor.user.id },
      'shop deleted',
    );
  }
  async create(actor: SessionActor, body: z.infer<typeof createShopSchema>) {
    const shop = await this.persistence.create(actor.user.id, body);
    await this.audit(actor, shop.id, 'SHOP_CREATED', { slug: shop.slug });
    return { shop };
  }
  async find(actor: ActorContext) {
    requireShopPermission(actor, 'settings.view');
    return { shop: await this.persistence.find(actor.shop.id) };
  }
  async update(actor: ActorContext, body: z.infer<typeof shopSettingsSchema>) {
    requireShopPermission(actor, 'settings.edit');
    const shop = await this.persistence.update(actor.shop, body);
    await this.audit(actor, shop.id, 'SHOP_UPDATED', {
      fields: Object.keys(body),
    });
    return { shop };
  }
  async profile(actor: SessionActor) {
    return {
      profile: await this.persistence.profile(actor.user.id),
      email: actor.user.email,
    };
  }
  async updateProfile(
    actor: SessionActor,
    body: z.infer<typeof updateProfileSchema>,
  ) {
    return {
      profile: await this.persistence.updateProfile(actor.user.id, body),
    };
  }
  password(
    actor: SessionActor,
    body: z.infer<typeof passwordSchema>,
    platform: string,
  ) {
    if (!actor.session) throw unauthorized();
    return this.auth.changePassword(actor.session, body, platform);
  }
}
