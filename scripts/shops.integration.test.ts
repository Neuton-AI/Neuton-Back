import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { AppModule } from '../src/app.js';
import * as schema from '../src/db/schema/index.js';
import { generateUniqueSlug } from '../src/lib/slug.js';
import {
  IdentityRepository,
  SessionVerifier,
} from '../src/modules/identity/identity.ports.js';
import { DrizzleIdentityRepository } from '../src/modules/identity/identity.repository.js';
import {
  createShopSchema,
  isSupportedCurrency,
  shopSettingsSchema,
} from '../src/modules/shops/contracts.js';
import {
  SHOPS_DATABASE,
  ShopsPersistence,
} from '../src/modules/shops/shops.persistence.js';
import { httpClient, testApplication } from './support/httpClient.js';
import { requireTestValue } from './support/requireTestValue.js';
import {
  skipWithoutDisposableDatabase,
  testDatabaseUrl,
} from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

const url = testDatabaseUrl;
test('onboarding rolls shop and owner back together and renamed slugs exclude only their own shop', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const namespace = `shops_${randomUUID().replaceAll('-', '')}`;
  const connection = postgres(requireTestValue(url), {
    max: 2,
    onnotice() {
      return undefined;
    },
    connection: { search_path: namespace },
  });
  const userId = randomUUID();
  try {
    await connection.unsafe(
      `CREATE SCHEMA ${namespace};CREATE TABLE ${namespace}.users(LIKE public.users INCLUDING ALL);CREATE TABLE ${namespace}.shops(LIKE public.shops INCLUDING ALL);CREATE TABLE ${namespace}.shop_members(LIKE public.shop_members INCLUDING ALL);ALTER TABLE ${namespace}.shop_members ADD FOREIGN KEY (user_id) REFERENCES ${namespace}.users(id), ADD CONSTRAINT fail_owner CHECK(role <> 'owner');`,
    );
    await connection`INSERT INTO users(id, email, password_hash) VALUES (${userId}, 'owner@example.test', 'unused-fixture-hash')`;
    const database = drizzle(connection, { schema });
    const persistence = new ShopsPersistence(database);
    const body = createShopSchema.parse({
      name: 'Existing',
      countryCode: 'IL',
    });
    await assert.rejects(persistence.create(userId, body));
    assert.equal(
      (await connection`SELECT count(*)::int as n FROM shops`)[0]?.n,
      0,
    );
    await connection.unsafe(
      'ALTER TABLE shop_members DROP CONSTRAINT fail_owner',
    );
    const first = await persistence.create(userId, body);
    const second = await persistence.create(
      userId,
      createShopSchema.parse({ name: 'Another', countryCode: ' es ' }),
    );
    assert.equal(first.slug, 'existing');
    assert.equal(first.countryCode, 'IL');
    assert.equal(second.countryCode, 'ES');
    assert.equal((await persistence.find(second.id)).countryCode, 'ES');
    await assert.rejects(
      connection`INSERT INTO shops(name, slug) VALUES ('Missing country', 'missing-country')`,
      { code: '23502' },
    );
    assert.equal(
      createShopSchema.safeParse({ name: 'Another' }).success,
      false,
    );
    assert.equal(
      createShopSchema.safeParse({ name: 'Another', countryCode: '123' })
        .success,
      false,
    );
    assert.equal(
      await generateUniqueSlug('Existing', database, {
        excludeShopId: second.id,
      }),
      'existing-1',
    );
    assert.equal(
      await generateUniqueSlug('Existing', database, {
        excludeShopId: first.id,
      }),
      'existing',
    );
    assert.equal(
      (
        await connection`SELECT role FROM shop_members WHERE shop_id=${first.id}`
      )[0]?.role,
      'owner',
    );
  } finally {
    await connection.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await connection.end({ timeout: 5 });
  }
});

test('shop settings require independent read and edit grants while personal profile remains available', {
  skip: skipWithoutDisposableDatabase,
  timeout: 20000,
}, async () => {
  const connection = postgres(requireTestValue(url));
  const database = drizzle(connection, { schema });
  const shopId = randomUUID();
  const foreignShopId = randomUUID();
  const accounts = (['owner', 'admin', 'member'] as const).map((role) => ({
    id: randomUUID(),
    email: `${randomUUID()}@example.test`,
    fullName: role,
    role,
  }));
  const [owner, admin, member] = accounts;
  assert.ok(owner && admin && member);
  const app = httpClient(
    await testApplication(AppModule, [
      [SHOPS_DATABASE, database],
      [IdentityRepository, new DrizzleIdentityRepository(database)],
      [
        SessionVerifier,
        {
          verify: (token: string) =>
            Promise.resolve(
              accounts.find((account) => account.id === token) ?? null,
            ),
        },
      ],
    ]),
  );
  const headers = (account: typeof owner, selectedShopId: string = shopId) => ({
    cookie: `__Host-neuton-session=${account.id}`,
    'x-shop-id': selectedShopId,
  });
  const read = (account: typeof owner, selectedShopId?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/v1/shop',
      headers: headers(account, selectedShopId),
    });
  const write = (account: typeof owner, hourlyLaborCost: number) =>
    app.inject({
      method: 'PATCH',
      url: '/api/v1/shop',
      headers: headers(account),
      payload: { hourlyLaborCost },
    });
  try {
    await database
      .insert(schema.users)
      .values(
        accounts.map(({ id, email, fullName }) => ({ id, email, fullName })),
      );
    await database.insert(schema.shops).values([
      {
        countryCode: 'ES',
        id: shopId,
        name: 'Settings shop',
        slug: shopId,
        hourlyLaborCost: '25.00',
      },
      {
        countryCode: 'ES',
        id: foreignShopId,
        name: 'Foreign shop',
        slug: foreignShopId,
        targetProfitMargin: '42.00',
        hourlyLaborCost: '58.00',
        deliveryBaseFee: '5.75',
      },
    ]);
    await database
      .insert(schema.shopMembers)
      .values(accounts.map(({ id, role }) => ({ shopId, userId: id, role })));
    await database
      .insert(schema.shopMembers)
      .values({ shopId: foreignShopId, userId: member.id, role: 'owner' });

    assert.equal((await read(member)).statusCode, 403);
    assert.equal((await write(member, 80)).statusCode, 403);
    assert.equal((await write(admin, 90)).statusCode, 403);
    assert.equal((await read(owner, foreignShopId)).statusCode, 403);
    for (const account of [owner, admin]) {
      const response = await read(account);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.equal(
        readTestResponseField(response.json(), 'shop', 'hourlyLaborCost'),
        '25.00',
      );
    }
    const edited = await write(owner, 30);
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(
      readTestResponseField(edited.json(), 'shop', 'hourlyLaborCost'),
      '30.00',
    );
    const validLocale = await app.inject({
      method: 'PATCH',
      url: '/api/v1/shop',
      headers: headers(owner),
      payload: { currency: 'ils', timezone: 'UTC' },
    });
    assert.equal(validLocale.statusCode, 200, validLocale.body);
    assert.equal(
      readTestResponseField(validLocale.json(), 'shop', 'currency'),
      'ILS',
    );
    assert.equal(
      readTestResponseField(validLocale.json(), 'shop', 'timezone'),
      'UTC',
    );
    for (const badPayload of [
      { currency: 'ZZZ' },
      { currency: '123' },
      { timezone: 'Not/Valid' },
      { timezone: '+02:00' },
    ]) {
      const rejected = await app.inject({
        method: 'PATCH',
        url: '/api/v1/shop',
        headers: headers(owner),
        payload: badPayload,
      });
      assert.equal(
        rejected.statusCode,
        400,
        `expected 400 for ${JSON.stringify(badPayload)}`,
      );
    }
    assert.equal(
      readTestResponseField(
        (await read(admin)).json(),
        'shop',
        'hourlyLaborCost',
      ),
      '30.00',
    );

    const personal = await app.inject({
      method: 'GET',
      url: '/api/v1/profile',
      headers: { cookie: headers(member).cookie },
    });
    assert.equal(personal.statusCode, 200, personal.body);
    assert.equal(
      readTestResponseField(personal.json(), 'profile', 'id'),
      member.id,
    );

    const session = async (account: typeof owner) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/session',
        headers: { cookie: headers(account).cookie },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.deepEqual(readTestResponseField(response.json(), 'uploadPolicy'), {
        maxFiles: 5,
        maxFileBytes: 10 * 1024 * 1024,
      });
      return z
        .array(
          z.object({
            role: z.string(),
            permissions: z.array(z.string()),
            shop: z.looseObject({ id: z.string() }),
          }),
        )
        .parse(readTestResponseField(response.json(), 'memberships'));
    };
    const memberships = await session(member);
    const restricted = memberships.find(({ shop }) => shop.id === shopId);
    assert.ok(restricted);
    assert.equal(restricted.role, 'member');
    assert.ok(restricted.permissions.includes('orders.create'));
    assert.ok(restricted.permissions.includes('team.view'));
    assert.ok(!restricted.permissions.includes('settings.view'));
    assert.deepEqual(Object.keys(restricted.shop).sort(), [
      'currency',
      'deliveryBaseFee',
      'id',
      'name',
      'timezone',
    ]);
    const owned = memberships.find(({ shop }) => shop.id === foreignShopId);
    assert.ok(owned && 'hourlyLaborCost' in owned.shop);
    assert.equal(owned.role, 'owner');
    assert.equal(owned.shop.hourlyLaborCost, '58.00');
    const [adminMembership] = await session(admin);
    assert.ok(adminMembership && 'hourlyLaborCost' in adminMembership.shop);
    assert.equal(adminMembership.shop.hourlyLaborCost, '30.00');

    for (const account of accounts) {
      const roster = await app.inject({
        method: 'GET',
        url: '/api/v1/shop/team/members',
        headers: headers(account),
      });
      assert.equal(roster.statusCode, 200, roster.body);
      assert.deepEqual(
        z
          .array(z.object({ role: z.string() }))
          .parse(readTestResponseField(roster.json(), 'members'))
          .map(({ role }) => role)
          .sort(),
        ['admin', 'member', 'owner'],
      );
    }
  } finally {
    await app.close();
    await connection`DELETE FROM shops WHERE id IN (${shopId}, ${foreignShopId})`;
    await connection`DELETE FROM users WHERE id IN ${connection(accounts.map((account) => account.id))}`;
    await connection.end();
  }
});

test('shopSettingsSchema accepts UTC, IANA time zones, and ISO 4217 currencies and rejects invalid locales', () => {
  for (const valid of [
    { currency: 'USD', timezone: 'UTC' },
    { currency: 'ils', timezone: 'Asia/Jerusalem' },
    { currency: 'EUR', timezone: 'America/New_York' },
  ]) {
    assert.equal(
      shopSettingsSchema.safeParse(valid).success,
      true,
      JSON.stringify(valid),
    );
  }
  assert.equal(isSupportedCurrency('USD'), true);
  assert.equal(isSupportedCurrency('ZZZ'), false);
  for (const invalid of [
    { currency: 'ZZZ' },
    { currency: '123' },
    { timezone: 'Not/Valid' },
    { timezone: '+02:00' },
  ]) {
    assert.equal(
      shopSettingsSchema.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  }
});
