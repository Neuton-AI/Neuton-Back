import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { SHOP_ROLES } from '../../db/schema/enums.js';
import {
  bindRequestIdentity,
  setRequestCompletionReason,
} from '../../http/request-context.js';
import {
  AppError,
  badRequest,
  forbidden,
  unauthorized,
} from '../../lib/errors.js';
import type { ActorContext } from './contracts.js';
import {
  IdentityRepository,
  SessionVerifier,
  type VerifiedSession,
} from './identity.ports.js';
import {
  protectSessionMutation,
  requireMatchingSession,
  sessionSecret,
} from './session-http.js';

@Injectable()
export class IdentityService {
  private readonly sessions: SessionVerifier;
  private readonly repository: IdentityRepository;

  constructor(
    @Inject(SessionVerifier) sessions: SessionVerifier,
    @Inject(IdentityRepository) repository: IdentityRepository,
  ) {
    this.sessions = sessions;
    this.repository = repository;
  }

  private async verifySession(request: Request): Promise<VerifiedSession> {
    const secret = sessionSecret(request);
    if (!secret) {
      setRequestCompletionReason(request, 'missing_session');
      throw unauthorized('Missing session cookie');
    }
    let session: VerifiedSession | null;
    if (this.sessions.verifyDetailed) {
      const result = await this.sessions.verifyDetailed(secret);
      if (result.status !== 'active') {
        setRequestCompletionReason(
          request,
          result.status === 'expired'
            ? 'expired_session'
            : result.status === 'changed'
              ? 'changed_session'
              : 'unknown',
        );
        throw unauthorized('Invalid or expired session');
      }
      session = result.user;
    } else {
      session = await this.sessions.verify(secret);
      if (!session) {
        setRequestCompletionReason(request, 'unknown');
        throw unauthorized('Invalid or expired session');
      }
    }
    if (session.session) {
      requireMatchingSession(request, session.session.id);
      protectSessionMutation(request, secret);
    }
    bindRequestIdentity(request, { userId: session.id });
    return session;
  }

  async authenticate(request: Request) {
    const session = await this.verifySession(request);
    const profile = await this.repository.findProfile(session.id);
    return {
      session: session.session,
      user: {
        id: session.id,
        email: session.email,
        fullName: profile?.fullName ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
      },
    };
  }

  async resolve(input: {
    request: Request;
    shopId?: string;
  }): Promise<Pick<ActorContext, 'user' | 'shop' | 'role'>> {
    const session = await this.verifySession(input.request);

    const requestedShopId = input.shopId;
    if (typeof requestedShopId !== 'string' || !requestedShopId.trim()) {
      setRequestCompletionReason(input.request, 'invalid_input');
      throw new AppError(
        400,
        'MISSING_SHOP_ID',
        'Missing required header: x-shop-id',
      );
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        requestedShopId,
      )
    ) {
      setRequestCompletionReason(input.request, 'invalid_input');
      throw badRequest('Invalid header: x-shop-id must be a UUID');
    }
    const membership = await this.repository.findMembership(
      session.id,
      requestedShopId,
    );
    if (
      !membership ||
      membership.shopId !== requestedShopId ||
      !SHOP_ROLES.includes(membership.role)
    ) {
      setRequestCompletionReason(input.request, 'permission_denied');
      throw forbidden('You do not have access to the requested shop');
    }
    const shop = await this.repository.findShop(membership.shopId);
    if (!shop || shop.id !== requestedShopId) {
      setRequestCompletionReason(input.request, 'permission_denied');
      throw forbidden('Shop not found');
    }
    bindRequestIdentity(input.request, { userId: session.id, shopId: shop.id });
    const profile = await this.repository.findProfile(session.id);
    return {
      user: {
        id: session.id,
        email: session.email,
        fullName: profile?.fullName ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
      },
      shop,
      role: membership.role,
    };
  }
}
