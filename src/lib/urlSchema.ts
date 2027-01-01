import { z } from 'zod';

export const urlSchema = z.stringFormat('url', (value) => URL.canParse(value));

export const httpsUrlSchema = z.stringFormat('url', (value) => {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
});
