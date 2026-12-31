import type { DynamicModule, Provider } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { apiLogger } from '../../lib/logger/index.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { GoogleAttemptStore } from './google-attempts.js';
import { GoogleFlowService } from './google-flow.service.js';
import {
  createGoogleOidc,
  GOOGLE_OIDC,
  type GoogleOidc,
  inspectGoogleConfig,
  readGoogleConfig,
} from './google-oidc.js';
import { IdentityRepository, SessionVerifier } from './identity.ports.js';
import { DrizzleIdentityRepository } from './identity.repository.js';
import { IdentityService } from './identity.service.js';
import { SessionGuard } from './session.guard.js';
import { SessionService } from './session.service.js';
import { ShopGuard } from './shop.guard.js';
import {
  createSignInLimiter,
  SIGN_IN_LIMITER,
  type SignInLimiter,
} from './signin-limiter.js';

const defaultProviders: Provider[] = [
  {
    provide: IdentityRepository,
    useFactory: async () =>
      new DrizzleIdentityRepository((await import('../../db/client.js')).db),
  },
  {
    provide: SessionService,
    useFactory: async () =>
      new SessionService((await import('../../db/client.js')).db),
  },
  {
    provide: SessionVerifier,
    inject: [SessionService],
    useFactory: (sessions: SessionService): SessionVerifier => ({
      async verify(secret) {
        const session = await sessions.resolve(secret);
        return session && { id: session.userId, email: session.email, session };
      },
      async verifyDetailed(secret) {
        const result = await sessions.resolveDetailed(secret);
        if (result.status !== 'active') return result;
        return {
          status: 'active',
          user: {
            id: result.session.userId,
            email: result.session.email,
            session: result.session,
          },
        };
      },
    }),
  },
  {
    provide: SIGN_IN_LIMITER,
    useFactory: async () => {
      const { env } = await import('../../env.js');
      return createSignInLimiter(
        env.UPSTASH_REDIS_URL,
        env.NODE_ENV,
        env.AUTH_RATE_LIMIT_KEY_SECRET,
      );
    },
  },
  {
    provide: AuthService,
    inject: [SessionService, SIGN_IN_LIMITER],
    useFactory: async (sessions: SessionService, limiter: SignInLimiter) =>
      new AuthService(
        (await import('../../db/client.js')).db,
        sessions,
        limiter,
      ),
  },
  {
    provide: GOOGLE_OIDC,
    useFactory: async () => {
      const { config, reasons } = inspectGoogleConfig(
        (await import('../../env.js')).env,
      );
      if (!config) {
        apiLogger.warn(
          { event: 'google_auth_disabled', reasons },
          'Google sign-in disabled due to missing or invalid configuration',
        );
        return null;
      }
      return createGoogleOidc(config);
    },
  },
  {
    provide: GoogleFlowService,
    inject: [SessionService, GOOGLE_OIDC],
    useFactory: async (sessions: SessionService, oidc: GoogleOidc | null) => {
      const config = readGoogleConfig((await import('../../env.js')).env);
      if (!oidc || !config) return null;
      const { db } = await import('../../db/client.js');
      return new GoogleFlowService(
        db,
        new GoogleAttemptStore(sessions, config.flowKey),
        oidc,
        sessions,
      );
    },
  },
];

@Module({
  controllers: [AuthController],
  providers: [...defaultProviders, IdentityService, ShopGuard, SessionGuard],
  exports: [AuthService, IdentityService, ShopGuard, SessionGuard],
})
export class IdentityModule {
  static register(options: {
    sessionVerifier: SessionVerifier;
    repository: IdentityRepository;
  }): DynamicModule {
    return {
      module: IdentityModule,
      providers: [
        { provide: SessionVerifier, useValue: options.sessionVerifier },
        { provide: IdentityRepository, useValue: options.repository },
      ],
    };
  }
}
