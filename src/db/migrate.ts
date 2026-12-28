import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { directSql as sql } from './direct-client.js';

const migrationsDir = join(process.cwd(), 'drizzle');
const BASELINE_FILE = '0000_baseline.sql';

const LEDGER_DDL = `
  CREATE TABLE IF NOT EXISTS public.__neuton_migrations (
    name text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

function checksum(raw: string): string {
  return createHash('sha256')
    .update(raw.replace(/\r\n/g, '\n'))
    .digest('hex')
    .slice(0, 16);
}

function splitStatements(raw: string): string[] {
  return raw
    .split(/(?:-->)?\s*statement-breakpoint/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function main() {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  if (files.length === 0) {
    process.stdout.write('No migrations found in ./drizzle\n');
    return;
  }

  await sql.unsafe(LEDGER_DDL);

  for (const file of files) {
    const raw = readFileSync(join(migrationsDir, file), 'utf8');
    const hash = checksum(raw);

    const existing = await sql<{ checksum: string }[]>`
      select checksum from public.__neuton_migrations
      where name = ${file}
    `;

    const applied = existing[0];
    if (applied) {
      if (applied.checksum !== hash) {
        throw new Error(
          `migration ${file} was already applied with checksum ${applied.checksum} but the file now hashes to ${hash}`,
        );
      }
      process.stdout.write(`skipped ${file} (already applied)\n`);
      continue;
    }

    const statements = splitStatements(raw);

    await sql.begin(async (tx) => {
      if (file === BASELINE_FILE) {
        const [state] = await tx<{ populated: boolean }[]>`
          select exists (
            select 1 from public.__neuton_migrations
            union all
            select 1 from pg_catalog.pg_class as relation
            join pg_catalog.pg_namespace as schema on schema.oid = relation.relnamespace
            where schema.nspname = 'public'
              and relation.relkind in ('r', 'p', 'f', 'v', 'm', 'S')
              and relation.relname <> '__neuton_migrations'
          ) as populated
        `;
        if (state?.populated) {
          throw new Error(
            `Fresh baseline ${file} requires an empty public schema and migration history. ` +
              'An existing legacy database needs a separate upgrade before using the baseline migration chain.',
          );
        }
      }

      for (const statement of statements) {
        await tx.unsafe(statement);
      }
      await tx`insert into public.__neuton_migrations (name, checksum) values (${file}, ${hash})`;
    });

    process.stdout.write(`applied ${file} (${statements.length} statements)\n`);
  }
}

main()
  .then(() => sql.end({ timeout: 5 }))
  .then(() => process.exit(0))
  .catch(async (error: unknown) => {
    console.error(error);
    await sql.end({ timeout: 5 }).catch(() => undefined);
    process.exit(1);
  });
