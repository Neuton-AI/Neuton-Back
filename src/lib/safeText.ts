import { z } from 'zod';

export const HTML_SAFE_MESSAGE = 'HTML markup is not allowed';

export function isHtmlSafe(value: string): boolean {
  return !/[<>]/.test(value);
}

export function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, '').replace(/[<>]/g, '');
}

export function htmlFree<S extends z.ZodType<string>>(schema: S): z.ZodEffects<S> {
  return schema.refine(isHtmlSafe, { message: HTML_SAFE_MESSAGE });
}
