import { Controller, Get, Inject, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ShopGuard } from '../identity/shop.guard.js';
import { IdentityService } from '../identity/identity.service.js';
import { CurrentActor } from '../identity/current-actor.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentSession, SessionGuard, type SessionActor } from '../identity/session.guard.js';
import { invitationEventScope, membershipEventScope, SyncEvents, SyncEventSource } from './sync-events.js';
import { readableDocumentKinds } from './contracts.js';
import { forbidden } from '../../lib/errors.js';

@Controller('api/v1')
export class SyncEventsController {
  constructor(
    @Inject(SyncEvents) private readonly events: SyncEvents,
    @Inject(SyncEventSource) private readonly source: SyncEventSource,
    @Inject(IdentityService) private readonly identity: IdentityService,
  ) {}

  @Get('sync/events')
  @UseGuards(ShopGuard)
  stream(
    @CurrentActor() actor: ActorContext,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    if (!readableDocumentKinds(actor.role).length) throw forbidden();
    const authorize = async () => {
      const current = await this.identity.resolve({ request, shopId: actor.shop.id });
      if (current.shop.id !== actor.shop.id || !readableDocumentKinds(current.role).length) throw forbidden();
    };
    return this.openStream(response, actor.log, actor.shop.id, 'reconcile', authorize,
      membershipEventScope(actor.shop.id, actor.user.id));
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
    return this.openStream(response, actor.log, invitationEventScope(actor.user.id), 'invitations-changed', authorize);
  }

  private async openStream(
    response: Response,
    log: ActorContext['log'],
    scope: string,
    eventName: 'reconcile' | 'invitations-changed',
    authorize: () => Promise<void>,
    accessScope?: string,
  ) {
    let closed = false;
    let pending = false;
    let sending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let detach = () => {};
    let detachAccess = () => {};
    const stop = () => {
      if (closed) return;
      closed = true;
      detach();
      detachAccess();
      clearTimeout(timer);
      clearInterval(heartbeat);
      response.end();
    };
    response.once('close', stop);
    const send = async () => {
      if (closed || sending) return;
      sending = true;
      pending = false; // Hints arriving during authorization need a trailing send.
      try {
        // Recheck membership/session before forwarding any hint, including recovery.
        await authorize();
        if (closed) return;
        if (!response.write(`event: ${eventName}\ndata: {}\n\n`)) stop(); // Bound slow-client buffering; reconnect will compare.
      } catch {
        stop();
      } finally {
        sending = false;
        if (pending && !closed) schedule();
      }
    };
    const schedule = () => {
      if (closed || timer || sending) return;
      timer = setTimeout(() => {
        timer = undefined;
        void send();
      }, 250 + Math.random() * 4000);
    };
    try {
      await this.source.ready();
      if (closed) return;
      response.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      detach = this.events.subscribe(scope, (event) => {
        if (event === 'unavailable' || event === 'removed') {
          stop();
          return;
        }
        pending = true;
        schedule();
      });
      if (accessScope) {
        detachAccess = this.events.subscribe(accessScope, (event) => {
          if (event !== 'access-change' || closed) return;
          pending = true;
          clearTimeout(timer);
          timer = undefined;
          void send();
        });
      }
      pending = true;
      await send(); // Initial reconciliation starts only after LISTEN and subscription are active.
      if (!closed)
        heartbeat = setInterval(async () => {
          if (closed) return;
          try {
            await authorize();
            if (closed) return;
            if (!response.write(': heartbeat\n\n')) stop();
          } catch {
            stop();
          }
        }, 15000);
    } catch {
      log.error(
        { event: 'sync_listener_unavailable' },
        'Sync listener unavailable',
      );
      if (!response.headersSent) response.status(503);
      stop();
    }
  }
}
