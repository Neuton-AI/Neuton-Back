import type { ShopRole } from '../../db/schema/enums.js';
import type { ShopContext } from './contracts.js';
import type { SessionRecord } from './session.service.js';

export type VerifiedSession = {
  id: string;
  email: string | null;
  session?: SessionRecord;
};

export type SessionVerificationResult =
  | { status: 'active'; user: VerifiedSession }
  | { status: 'expired' | 'changed' | 'invalid' };

export abstract class SessionVerifier {
  abstract verify(secret: string): Promise<VerifiedSession | null>;
  verifyDetailed?(secret: string): Promise<SessionVerificationResult>;
}

export abstract class IdentityRepository {
  abstract findProfile(
    userId: string,
  ): Promise<{ fullName: string | null; avatarUrl: string | null } | null>;
  abstract findMembership(
    userId: string,
    shopId: string,
  ): Promise<{ shopId: string; role: ShopRole } | null>;
  abstract findShop(shopId: string): Promise<ShopContext | null>;
}
