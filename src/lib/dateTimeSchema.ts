import { z } from 'zod';

const date = z.regexes.date.source.slice(1, -1);
const time = z.regexes.time({}).source.slice(1, -1);

export function dateTimeSchema({ offset = false } = {}) {
  const zone = offset ? '(?:Z|[+-]\\d{2}:?\\d{2})' : 'Z';
  return z.stringFormat('datetime', new RegExp(`^${date}T${time}${zone}$`));
}
