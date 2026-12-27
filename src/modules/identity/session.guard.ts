import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { HttpRequest } from '../../http/request-context.js';
import { unauthorized } from '../../lib/errors.js';
import type { ActorContext } from './contracts.js';
import { IdentityService } from './identity.service.js';
import type { SessionRecord } from './session.service.js';
export type SessionActor = Omit<ActorContext, 'shop' | 'role'> & {
  session?: SessionRecord;
};
interface SessionRequest extends HttpRequest {
  sessionActor?: SessionActor;
}
@Injectable()
export class SessionGuard implements CanActivate {
  private readonly identity: IdentityService;

  constructor(@Inject(IdentityService) identity: IdentityService) {
    this.identity = identity;
  }
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<SessionRequest>();
    const { user, session } = await this.identity.authenticate(request);
    request.log = request.log.child({ userId: user.id });
    request.sessionActor = {
      user,
      session,
      requestId: request.requestId,
      traceId: request.traceId,
      ipAddress: request.ip,
      log: request.log,
    };
    return true;
  }
}
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): SessionActor => {
    const actor = context
      .switchToHttp()
      .getRequest<SessionRequest>().sessionActor;
    if (!actor) throw unauthorized();
    return actor;
  },
);
