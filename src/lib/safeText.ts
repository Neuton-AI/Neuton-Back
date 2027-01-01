import type { z } from 'zod';

export const HTML_SAFE_MESSAGE = 'HTML markup is not allowed';
export const CONTROL_CHAR_MESSAGE = 'Control characters are not allowed';

function isDisallowedControlCode(code: number): boolean {
  if (code === 127) return true;
  return code < 32 && code !== 9 && code !== 10 && code !== 13;
}

export function isHtmlSafe(value: string): boolean {
  return !/[<>]/.test(value);
}

export function isControlCharFree(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isDisallowedControlCode(value.charCodeAt(index))) {
      return false;
    }
  }
  return true;
}

export function stripControlChars(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    if (!isDisallowedControlCode(value.charCodeAt(index))) {
      result += value.charAt(index);
    }
  }
  return result;
}

export function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, '').replace(/[<>]/g, '');
}

export function htmlFree<S extends z.ZodType<string>>(schema: S): S {
  return schema
    .refine(isHtmlSafe, { message: HTML_SAFE_MESSAGE })
    .refine(isControlCharFree, { message: CONTROL_CHAR_MESSAGE });
}
