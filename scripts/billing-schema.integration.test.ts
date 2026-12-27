import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import postgres from 'postgres';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('shop billing defaults to Free and usage reservations cannot cross shops', {
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const sql = postgres(requireTestValue(testDatabaseUrl), { max: 1 });
  const shopId = randomUUID();
  const otherShopId = randomUUID();
  try {
    const documentId = randomUUID();
    const periodStart = '2026-11-01T00:00:00Z';
    await sql`insert into shops (country_code, id, name, slug) values
      ('ES', ${shopId}, 'Billing fixture', ${shopId}), ('ES', ${otherShopId}, 'Other shop', ${otherShopId})`;
    const [billing] =
      await sql`insert into shop_billing (shop_id) values (${shopId}) returning plan`;
    assert.equal(billing?.plan, 'free');
    const rerun = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        './scripts/support/testEnv.ts',
        'src/db/migrate.ts',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          NEUTON_SKIP_ENV_FILES: '1',
          DIRECT_DATABASE_URL: requireTestValue(testDatabaseUrl),
        },
      },
    );
    assert.match(rerun, /skipped 0000_baseline\.sql \(already applied\)/);
    const [preserved] = await sql`select name from shops where id = ${shopId}`;
    assert.equal(preserved?.name, 'Billing fixture');
    await sql`insert into receipt_usage_periods (shop_id, starts_at, ends_at, timezone)
      values (${shopId}, ${periodStart}, '2026-12-01T00:00:00Z', 'UTC')`;
    const reserve = (
      id: string,
    ) => sql`insert into document_usage (shop_id, kind, document_id, period_start, lease_until)
      values (${id}, 'receipt', ${documentId}, ${periodStart}, '2026-11-30T00:00:00Z')`;
    await reserve(shopId);
    await assert.rejects(reserve(shopId), { code: '23505' });
    await assert.rejects(reserve(otherShopId), { code: '23503' });
  } finally {
    await sql`delete from shops where id in (${shopId}, ${otherShopId})`;
    await sql.end();
  }
});
