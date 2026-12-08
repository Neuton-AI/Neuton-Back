import './support/testEnv.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import postgres from 'postgres';
import { skipWithoutDisposableDatabase, testDatabaseUrl } from './support/testEnv.js';

test('migration runner accepts the original ledger names for the two renamed order migrations', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const sql = postgres(testDatabaseUrl!);
  const renames = [
    ['0059_retire_order_upload_storage.sql', '0057_retire_order_upload_storage.sql'],
    ['0060_require_order_financial_snapshots.sql', '0058_require_order_financial_snapshots.sql'],
  ] as const;
  try {
    await sql.begin(async (tx) => {
      for (const [current, original] of renames) {
        const updated = await tx`
          update public.__neuton_migrations set name = ${original} where name = ${current}
          returning name
        `;
        assert.equal(updated.length, 1);
      }
    });
    const output = execFileSync(process.execPath, [
      '--import', 'tsx', '--import', './scripts/support/testEnv.ts', 'src/db/migrate.ts',
    ], { encoding: 'utf8', timeout: 20000 });
    for (const [current] of renames) {
      assert.ok(output.includes(`skipped ${current} (already applied)`));
    }
  } finally {
    await sql.begin(async (tx) => {
      for (const [current, original] of renames) {
        await tx`update public.__neuton_migrations set name = ${current} where name = ${original}`;
      }
    });
    await sql.end();
  }
});
