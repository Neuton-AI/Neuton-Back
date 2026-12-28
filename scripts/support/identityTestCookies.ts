import { z } from 'zod';

export function readIdentityTestCookies(header: unknown): string[] {
  return z.array(z.string()).parse(header);
}
