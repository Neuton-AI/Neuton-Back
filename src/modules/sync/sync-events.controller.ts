import { Controller, Get, Inject, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { forbidden } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { IdentityService } from '../identity/identity.service.js';
import {
  CurrentSession,
  type SessionActor,
  SessionGuard,
} from '../identity/session.guard.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { readableDocumentKinds } from './contracts.js';
import {
  invitationEventScope,
  membershipEventScope,
  SyncEventSource,
  SyncEvents,
} from './sync-events.js';

@Controller('api/v1')
export class SyncEventsController {
  private readonly events: SyncEvents;
  private readonly source: SyncEventSource;
  private readonly identity: IdentityService;

  constructor(
    @Inject(SyncEvents) events: SyncEvents,
    @Inject(SyncEventSource) source: SyncEventSource,
    @Inject(IdentityService) identity: IdentityService,
  ) {
    this.events = events;
    this.source = source;
    this.identity = identity;
  }

  @Get('sync/events')
  @UseGuards(ShopGuard)
  stream(
    @CurrentActor() actor: ActorContext,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    if (!readableDocumentKinds(actor.role).length) throw forbidden();
    const authorize = async () => {
      const current = await this.identity.resolve({
        request,
        shopId: actor.shop.id,
      });
      if (
        current.shop.id !== actor.shop.id ||
        !readableDocumentKinds(current.role).length
      )
        throw forbidden();
    };
    return this.openStream(
      response,
      actor.log,
      actor.shop.id,
      'reconcile',
      authorize,
      membershipEventScope(actor.shop.id, actor.user.id),
    );
  }

  @Get('shop-invitations/events')
  @UseGuards(SessionGuard)
  invitationStream(
    @CurrentSession() actor: SessionActor,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const authorize = async () => {
      const current = await this.identity.authenticate(request);
      if (current.user.id !== actor.user.id) throw forbidden();
    };
    return this.openStream(
      response,
      actor.log,
      invitationEventScope(actor.user.id),
      'invitations-changed',
      authorize,
    );
  }

  private async openStream(
    response: Response,
    log: ActorContext['log'],
    scope: string,
    eventName: 'reconcile' | 'invitations-changed',
    authorize: () => Promise<void>,
    accessScope?: string,
  ) {
    const state: {
      closed: boolean;
      pending: boolean;
      sending: boolean;
      timer: ReturnType<typeof setTimeout> | undefined;
      heartbeat: ReturnType<typeof setInterval> | undefined;
      detach: (() => void) | undefined;
      detachAccess: (() => void) | undefined;
    } = {
      closed: false,
      pending: false,
      sending: false,
      timer: undefined,
      heartbeat: undefined,
      detach: undefined,
      detachAccess: undefined,
    };
    const isClosed = (): boolean => state.closed;
    const isPending = (): boolean => state.pending;
    const stop = () => {
      if (isClosed()) {
        return;
      }
      state.closed = true;
      state.detach?.();
      state.detachAccess?.();
      clearTimeout(state.timer);
      clearInterval(state.heartbeat);
      response.end();
    };
    response.once('close', stop);
    const send = async () => {
      if (isClosed() || state.sending) {
        return;
      }
      state.sending = true;
      state.pending = false;
      try {
        await authorize();
        if (isClosed()) {
          return;
        }
        if (!response.write(`event: ${eventName}\ndata: {}\n\n`)) {
          stop();
        }
      } catch {
        stop();
      } finally {
        state.sending = false;
        if (isPending() && !isClosed()) {
          schedule();
        }
      }
    };
    const schedule = () => {
      if (isClosed() || state.timer || state.sending) {
        return;
      }
      state.timer = setTimeout(
        () => {
          state.timer = undefined;
          send().catch(stop);
        },
        250 + Math.random() * 4000,
      );
    };
    const sendHeartbeat = async () => {
      if (isClosed()) {
        return;
      }
      try {
        await authorize();
        if (isClosed()) {
          return;
        }
        if (!response.write(': heartbeat\n\n')) {
          stop();
        }
      } catch {
        stop();
      }
    };
    try {
      await this.source.ready();
      if (isClosed()) {
        return;
      }
      response.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      state.detach = this.events.subscribe(scope, (event) => {
        if (event === 'unavailable' || event === 'removed') {
          stop();
          return;
        }
        state.pending = true;
        schedule();
      });
      if (accessScope) {
        state.detachAccess = this.events.subscribe(accessScope, (event) => {
          if (event !== 'access-change' || isClosed()) {
            return;
          }
          state.pending = true;
          clearTimeout(state.timer);
          state.timer = undefined;
          send().catch(stop);
        });
      }
      state.pending = true;
      await send();
      if (!isClosed()) {
        state.heartbeat = setInterval(() => {
          sendHeartbeat().catch(stop);
        }, 15000);
      }
    } catch {
      log.error(
        { event: 'sync_listener_unavailable' },
        'Sync listener unavailable',
      );
      if (!response.headersSent) {
        response.status(503);
      }
      stop();
    }
  }
}
