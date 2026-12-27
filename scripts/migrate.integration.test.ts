import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import postgres from 'postgres';
import { resolveDirectDatabaseUrl } from '../src/db/direct-database-url.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';

test('resolveDirectDatabaseUrl requires an explicit non-pooled connection URL', () => {
  for (const missing of [undefined, '', '   ']) {
    assert.throws(
      () => resolveDirectDatabaseUrl(missing),
      /Set DIRECT_DATABASE_URL to a direct PostgreSQL connection URL/,
    );
  }

  for (const invalid of [
    'not-a-url',
    'https://db.example.com/neuton',
    'postgresql:neuton',
  ]) {
    assert.throws(
      () => resolveDirectDatabaseUrl(invalid),
      /DIRECT_DATABASE_URL must be a valid PostgreSQL connection URL/,
    );
  }

  assert.throws(
    () =>
      resolveDirectDatabaseUrl(
        'postgresql://user:pass@ep-cool-morning-pooler.us-east-2.aws.neon.tech/neondb',
      ),
    /without -pooler/,
  );

  assert.throws(
    () =>
      resolveDirectDatabaseUrl(
        'postgresql://postgres.project:pass@aws-0-eu-central-1.pooler.supabase.com:6543/postgres',
      ),
    /without a transaction pooler/,
  );

  const directNeon =
    'postgresql://user:pass@ep-cool-morning.us-east-2.aws.neon.tech/neondb?sslmode=require';
  assert.equal(resolveDirectDatabaseUrl(`  ${directNeon}  `), directNeon);

  const directLocal = 'postgres://user:pass@127.0.0.1/neuton';
  assert.equal(resolveDirectDatabaseUrl(directLocal), directLocal);
});

test('migrator requires DIRECT_DATABASE_URL, applies baseline idempotently twice, and rejects altered checksums', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const admin = postgres(requireTestValue(testDatabaseUrl), {
    max: 1,
    onnotice: () => undefined,
  });
  const dbName = 'neuton_migrate_verify';
  const verifyUrl = new URL(`/${dbName}`, requireTestValue(testDatabaseUrl))
    .href;

  const runMigrate = (directDatabaseUrl: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts'], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        NEUTON_SKIP_ENV_FILES: '1',
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
        DIRECT_DATABASE_URL: directDatabaseUrl,
      },
    });

  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);

  const verifySql = postgres(verifyUrl, { max: 1 });
  try {
    const missingDirect = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/db/migrate.ts'],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          NEUTON_SKIP_ENV_FILES: '1',
          NODE_ENV: 'test',
          DATABASE_URL: verifyUrl,
          DIRECT_DATABASE_URL: '',
        },
      },
    );
    assert.notEqual(missingDirect.status, 0);
    assert.match(missingDirect.stderr, /Set DIRECT_DATABASE_URL/);

    const pooledDirect = runMigrate(
      'postgresql://user:pass@ep-demo-pooler.us-east-2.aws.neon.tech/neondb',
    );
    assert.notEqual(pooledDirect.status, 0);
    assert.match(pooledDirect.stderr, /without -pooler/);

    const initial = runMigrate(verifyUrl);
    assert.equal(initial.status, 0, initial.stderr);
    assert.match(
      initial.stdout,
      /applied 0000_baseline\.sql \(\d+ statements\)/,
    );

    const firstRepeat = runMigrate(verifyUrl);
    assert.equal(firstRepeat.status, 0, firstRepeat.stderr);
    assert.match(
      firstRepeat.stdout,
      /skipped 0000_baseline\.sql \(already applied\)/,
    );

    const secondRepeat = runMigrate(verifyUrl);
    assert.equal(secondRepeat.status, 0, secondRepeat.stderr);
    assert.match(
      secondRepeat.stdout,
      /skipped 0000_baseline\.sql \(already applied\)/,
    );

    await verifySql`
        update public.__neuton_migrations
        set checksum = 'c343f772f7d075d6'
        where name = '0000_baseline.sql'
      `;

    const tampered = runMigrate(verifyUrl);
    assert.equal(tampered.status, 1);
    assert.match(
      tampered.stderr,
      /migration 0000_baseline\.sql was already applied with checksum c343f772f7d075d6 but the file now hashes to [0-9a-f]{16}/,
    );
  } finally {
    await verifySql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }
});

test('migrator refuses to install a missing baseline on a populated schema', {
  skip: skipWithoutDisposableDatabase,
  timeout: 30000,
}, async () => {
  const admin = postgres(requireTestValue(testDatabaseUrl), {
    max: 1,
    onnotice: () => undefined,
  });
  const dbName = 'neuton_migrate_legacy_verify';
  const verifyUrl = new URL(`/${dbName}`, requireTestValue(testDatabaseUrl))
    .href;
  await admin.unsafe(`CREATE DATABASE ${dbName}`);

  const legacySql = postgres(verifyUrl, { max: 1 });
  try {
    await legacySql`create table public.audit_logs (id integer primary key)`;
    await legacySql`insert into public.audit_logs values (1)`;
    await legacySql`create table public.__neuton_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now()
    )`;
    await legacySql`insert into public.__neuton_migrations (name, checksum)
      values ('0060_require_order_financial_snapshots.sql', 'legacy')`;

    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/db/migrate.ts'],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          NEUTON_SKIP_ENV_FILES: '1',
          NODE_ENV: 'test',
          DATABASE_URL: verifyUrl,
          DIRECT_DATABASE_URL: verifyUrl,
        },
      },
    );

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Fresh baseline 0000_baseline\.sql requires an empty public schema/,
    );
    assert.match(result.stderr, /legacy database needs a separate upgrade/);
    assert.deepEqual(
      [...(await legacySql`select id from public.audit_logs`)],
      [{ id: 1 }],
    );
    assert.deepEqual(
      [
        ...(await legacySql`select name, checksum from public.__neuton_migrations`),
      ],
      [
        {
          name: '0060_require_order_financial_snapshots.sql',
          checksum: 'legacy',
        },
      ],
    );
  } finally {
    await legacySql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }
});
