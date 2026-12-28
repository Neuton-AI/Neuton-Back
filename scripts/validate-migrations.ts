import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatSqlError, hasSqlDetails, loadModule, parse } from 'libpg-query';

import { z } from 'zod';

const migrationsDir = join(process.cwd(), 'drizzle');
const BREAKPOINT = /(?:-->)?\s*statement-breakpoint/;

const files = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort();

const journalSchema = z.object({
  entries: z.array(z.object({ tag: z.string() })),
});
const journal = journalSchema.parse(
  JSON.parse(
    readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8'),
  ),
);
const journalFiles = journal.entries.map(({ tag }) => `${tag}.sql`);
if (
  !files.length ||
  journalFiles[0] !== files[0] ||
  journalFiles.some((file) => !files.includes(file))
) {
  throw new Error(
    'Drizzle journal must start with the SQL baseline and reference existing migrations',
  );
}

let failures = 0;

await loadModule();

for (const file of files) {
  const raw = readFileSync(join(migrationsDir, file), 'utf8');
  const statements = raw
    .split(BREAKPOINT)
    .map((s) => s.trim())
    .filter(Boolean);
  const before = failures;

  for (const [index, statement] of statements.entries()) {
    try {
      await parse(statement);
    } catch (error) {
      failures += 1;
      const message = hasSqlDetails(error)
        ? formatSqlError(error, statement)
        : error instanceof Error
          ? error.message
          : String(error);
      console.error(
        `FAIL ${file} statement ${index + 1}/${statements.length}\n${message}\n`,
      );
    }
  }

  if (failures === before) {
    process.stdout.write(`ok   ${file} (${statements.length} statements)\n`);
  }
}

if (failures > 0) {
  console.error(`${failures} statement(s) failed to parse`);
  process.exit(1);
}
