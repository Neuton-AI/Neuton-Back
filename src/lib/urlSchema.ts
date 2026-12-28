import { z } from 'zod';

export const urlSchema = z.stringFormat('url', (value) => URL.canParse(value));
