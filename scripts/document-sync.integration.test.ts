import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ZodError, z } from 'zod';
import { AppError } from '../src/lib/errors.js';
import { apiLogger } from '../src/lib/logger/index.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import { projectOrderResponse } from '../src/modules/orders/order-response.js';
import type {
  ChangesRequest,
  SyncMutation,
} from '../src/modules/sync/contracts.js';
import { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import { SyncService } from '../src/modules/sync/sync.service.js';
import { asyncTestResult } from './support/asyncTestResult.js';
import { requireTestValue } from './support/requireTestValue.js';
import { skipWithoutDisposableDatabase } from './support/testEnv.js';
import { readTestResponseField } from './support/testResponse.js';

// Explicit opt-in prevents this suite from applying fixtures to a configured production database.
test('sync retries, conflicts, tombstones and order create completion preserve commit and rollback effects', {
  timeout: 60_000,
  skip: skipWithoutDisposableDatabase,
}, async () => {
  const [{ db, sql: connection }, { sql }, { buildSyncApplication }] =
    await Promise.all([
      import('../src/db/client.js'),
      import('drizzle-orm'),
      import('./support/syncApp.js'),
    ]);
  const shopId = randomUUID();
  const foreignShopId = randomUUID();
  const foreignDocuments = [
    { kind: 'order', id: randomUUID(), endpoint: 'orders' },
    { kind: 'receipt', id: randomUUID(), endpoint: 'receipts' },
    { kind: 'recipe', id: randomUUID(), endpoint: 'recipes' },
  ] as const;
  const userId = randomUUID();
  const recipeId = randomUUID();
  const app = await buildSyncApplication(
    db,
    {
      id: shopId,
      name: 'Sync fixture',
      slug: shopId,
      currency: 'USD',
      timezone: 'UTC',
      countryCode: 'ES',
      storeAddress: null,
      targetProfitMargin: '30',
      hourlyLaborCost: '25',
      deliveryBaseFee: '5',
    },
    userId,
  );
  try {
    await db.execute(
      sql`insert into public.users(id,email, password_hash) VALUES (${userId}::uuid, 'sync@example.com', 'unused-fixture-hash')`,
    );
    await db.execute(
      sql`insert into shops(country_code, id,name,slug) values ('ES', ${shopId}::uuid,'Sync fixture',${shopId})`,
    );
    await db.execute(
      sql`insert into shop_members(shop_id,user_id,role) values (${shopId},${userId},'owner')`,
    );
    await db.execute(
      sql`insert into recipes(id,shop_id,name,status) values (${recipeId}::uuid,${shopId}::uuid,'Original','unverified')`,
    );
    const headers = {
      cookie: '__Host-neuton-session=test-session',
      'x-shop-id': shopId,
    };
    const changes = async (payload: ChangesRequest = {}) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/sync/changes',
        headers,
        payload,
      });
      assert.equal(response.statusCode, 200, response.body);
      const kind = z.enum(['receipt', 'recipe', 'order']);
      const page = z
        .object({
          status: z.string(),
          kinds: z.array(kind),
          cursor: z.string(),
          accessKey: z.string(),
          documents: z.array(
            z.object({
              kind,
              id: z.string(),
              updatedAt: z.number(),
              deleted: z.boolean(),
            }),
          ),
        })
        .parse(response.json());
      assert.equal(page.status, 'changes');
      return page;
    };
    const document = async (id: string) => {
      const result = (await changes()).documents.find(
        (entry) => entry.id === id,
      );
      assert.ok(result, `Expected sync metadata for ${id}`);
      return result;
    };
    await db.execute(
      sql`insert into shops(country_code, id,name,slug) values ('ES', ${foreignShopId}::uuid,'Foreign shop',${foreignShopId})`,
    );
    await db.execute(sql`insert into orders(id,shop_id,order_number,profit_snapshot)
        values (${foreignDocuments[0].id}::uuid,${foreignShopId}::uuid,1,0)`);
    await db.execute(
      sql`insert into receipts(id,shop_id) values (${foreignDocuments[1].id}::uuid,${foreignShopId}::uuid)`,
    );
    await db.execute(
      sql`insert into recipes(id,shop_id,name) values (${foreignDocuments[2].id}::uuid,${foreignShopId}::uuid,'Foreign recipe')`,
    );
    const initial = await changes();
    assert.deepEqual(initial.kinds, ['receipt', 'recipe', 'order']);
    assert.deepEqual(
      initial.documents.map(({ id }) => id),
      [recipeId],
    );
    for (const { endpoint, id } of foreignDocuments) {
      const snapshot = await app.inject({
        method: 'GET',
        url: `/api/v1/${endpoint}/${id}`,
        headers: { ...headers, 'x-sync-snapshot': 'true' },
      });
      assert.equal(snapshot.statusCode, 404, snapshot.body);
      assert.equal(
        readTestResponseField(snapshot.json(), 'error', 'message'),
        'Document not found',
      );
    }
    const first = requireTestValue(initial.documents[0]);
    const version = first.updatedAt + 100;
    const sync = new SyncService(new SyncPersistence(db));
    const actor: ActorContext = {
      role: 'owner',
      user: { id: userId, email: null, fullName: null, avatarUrl: null },
      shop: {
        id: shopId,
        name: 'Sync fixture',
        slug: shopId,
        currency: 'USD',
        timezone: 'UTC',
        countryCode: 'ES',
        storeAddress: null,
        targetProfitMargin: '30',
        hourlyLaborCost: '25',
        deliveryBaseFee: '5',
      },
      requestId: randomUUID(),
      traceId: randomUUID(),
      log: apiLogger,
    };
    const guarded: SyncMutation = {
      action: { permission: 'recipes.edit' },
      projectResponse: (current, body) => ({ currentRole: current.role, body }),
      mutationId: randomUUID(),
      version: first.updatedAt + 10,
      baseVersion: first.updatedAt,
      kind: 'recipe',
      documentId: recipeId,
      requireExistingDocument: true,
      method: 'PATCH',
      path: `/recipes/${recipeId}`,
      body: { name: 'Projection test' },
      status: 200,
    };
    let writes = 0;
    let effects = 0;
    const operation: Parameters<SyncService['mutate']>[2] = (
      _tx,
      afterCommit,
    ) =>
      asyncTestResult(() => {
        writes++;
        afterCommit(() => {
          effects++;
          return Promise.resolve();
        });
        return { saved: true };
      });
    const denied = { ...actor, role: 'member' as const };
    assert.deepEqual((await sync.mutate(actor, guarded, operation)).body, {
      currentRole: 'owner',
      body: { saved: true },
    });
    assert.deepEqual(
      (await sync.mutate({ ...actor, role: 'admin' }, guarded, operation)).body,
      { currentRole: 'admin', body: { saved: true } },
    );
    await assert.rejects(sync.mutate(denied, guarded, operation), {
      statusCode: 403,
    });
    await assert.rejects(
      sync.mutate(denied, { ...guarded, mutationId: undefined }, operation),
      { statusCode: 403 },
    );
    await assert.rejects(
      sync.mutate(
        { ...actor, user: { ...actor.user, id: randomUUID() } },
        guarded,
        operation,
      ),
      { statusCode: 409 },
    );
    await assert.rejects(
      sync.mutate(
        { ...actor, shop: { ...actor.shop, id: randomUUID() } },
        guarded,
        operation,
      ),
      { statusCode: 404 },
    );
    await assert.rejects(
      sync.mutate(actor, { ...guarded, body: {} }, operation),
      { statusCode: 409 },
    );
    assert.deepEqual(
      (
        await sync.mutate(
          actor,
          {
            ...guarded,
            mutationId: randomUUID(),
            version: first.updatedAt,
          },
          operation,
        )
      ).body,
      { currentRole: 'owner', body: { syncConflict: true } },
    );
    assert.equal(writes, 1);
    assert.equal(effects, 1);
    await assert.rejects(
      sync.mutate(actor, { ...guarded, mutationId: undefined }, operation),
      ZodError,
    );
    assert.equal(writes, 1);
    assert.equal(effects, 1);
    const mutationId = randomUUID();
    const patch = (
      name: string,
      updatedAt: number,
      baseVersion: number,
      id = randomUUID(),
    ) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/recipes/${recipeId}`,
        headers: {
          ...headers,
          'x-sync-id': id,
          'x-sync-version': String(updatedAt),
          'x-sync-base-version': String(baseVersion),
        },
        payload: {
          name,
          ...(name === 'First edit'
            ? {
                ingredients: [
                  {
                    extractedName: 'Flour',
                    rawMaterialName: 'Flour',
                    quantity: 1,
                    rawSrcUnit: 'g',
                  },
                ],
              }
            : {}),
        },
      });
    const pushed = await patch(
      'First edit',
      version,
      first.updatedAt,
      mutationId,
    );
    assert.equal(pushed.statusCode, 200, pushed.body);
    assert.equal(
      readTestResponseField(pushed.json(), 'recipe', 'name'),
      'First edit',
    );
    assert.equal((await document(recipeId)).updatedAt, version);
    assert.deepEqual(
      (await patch('First edit', version, first.updatedAt, mutationId)).json(),
      pushed.json(),
    );
    assert.equal(
      (await patch('Different request', version, first.updatedAt, mutationId))
        .statusCode,
      409,
    );
    assert.equal(
      (await patch('Newer edit', version + 100, version)).statusCode,
      200,
    );
    assert.equal(
      readTestResponseField(
        (await patch('Delayed older client', version + 50, version)).json(),
        'syncConflict',
      ),
      true,
    );
    const row = await db.execute(
      sql`select name from recipes where id=${recipeId}::uuid`,
    );
    assert.equal(row[0]?.name, 'Newer edit');
    const current = await changes();
    const { cursor, accessKey } = current;
    assert.deepEqual((await changes({ cursor, accessKey })).documents, []);
    const invalid = await patch('', version + 200, version + 100);
    assert.equal(invalid.statusCode, 400);
    assert.equal((await document(recipeId)).updatedAt, version + 100);
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/sync/changes',
          payload: {},
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/sync/changes',
          headers: { ...headers, 'x-shop-id': randomUUID() },
          payload: {},
        })
      ).statusCode,
      403,
    );
    const inventoryId = randomUUID();
    await db.execute(sql`insert into inventory_items(id,shop_id,name,raw_material_name,unit,base_unit,base_unit_amount,base_unit_cost)
        values (${inventoryId}::uuid,${shopId}::uuid,'Flour','Flour','kg','g',1000,0.002)`);
    await db.execute(
      sql`update recipe_ingredients set inventory_item_id=${inventoryId}::uuid where recipe_id=${recipeId}::uuid`,
    );
    const beforeCostChange = (await document(recipeId)).updatedAt;
    await db.execute(
      sql`update inventory_items set base_unit_cost=0.003, base_unit_average_cost=0.003 where id=${inventoryId}::uuid`,
    );
    const beforeShopChange = (await document(recipeId)).updatedAt;
    assert.ok(beforeShopChange > beforeCostChange);
    await db.execute(
      sql`update shops set target_profit_margin=35 where id=${shopId}::uuid`,
    );
    // A failure saving the sync retry receipt must roll back the domain
    // mutation without publishing a successful order audit.
    const orderRecipeId = randomUUID();
    await db.execute(sql`insert into recipes(id,shop_id,name,status)
        values (${orderRecipeId}::uuid,${shopId}::uuid,'Order fixture','verified')`);
    await db.execute(sql`insert into recipe_ingredients(shop_id,recipe_id,inventory_item_id,extracted_name,raw_material_name,quantity,raw_src_unit,base_unit,base_unit_amount)
        values (${shopId}::uuid,${orderRecipeId}::uuid,${inventoryId}::uuid,'Flour','Flour',1000,'g','g',1000)`);
    const rejectedMutation = randomUUID();
    const constraintName = `sync_order_rollback_${shopId.replaceAll('-', '')}`;
    const orderPayload = {
      customerName: 'Dana',
      destinationAddress: 'Market Street',
      orderDate: '2024-02-29T12:00:00Z',
      deliveryFee: '0.00',
      deliveryDate: '2024-02-29',
      items: [
        { recipeId: orderRecipeId, quantity: 1, expectedUnitPrice: '4.05' },
      ],
    };
    const orderVersion = Date.now() + 100_000;
    const rejectedCreateHeaders: Record<string, string>[] = [
      { 'x-sync-id': randomUUID() },
      { 'x-sync-version': String(orderVersion) },
      {
        'x-sync-id': randomUUID(),
        'x-sync-version': String(orderVersion),
        'x-sync-base-version': '1',
      },
    ];
    for (const metadata of rejectedCreateHeaders) {
      const rejected = await app.inject({
        method: 'POST',
        url: '/api/v1/orders',
        headers: { ...headers, ...metadata },
        payload: orderPayload,
      });
      assert.equal(rejected.statusCode, 400, rejected.body);
    }
    const mutateOrder = (
      path: string,
      mutation: string,
      version: number,
      payload?: object,
      baseVersion?: number,
    ) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/orders${path}`,
        headers: {
          ...headers,
          'x-sync-id': mutation,
          'x-sync-version': String(version),
          ...(baseVersion === undefined
            ? {}
            : { 'x-sync-base-version': String(baseVersion) }),
        },
        payload,
      });
    const audits = () =>
      db.execute(sql`select event_type from audit_logs
        where shop_id=${shopId}::uuid and event_type like 'ORDER_%' order by created_at`);
    const rejectReceipt = async (
      mutate: () => ReturnType<typeof mutateOrder>,
    ) => {
      await db.execute(sql`alter table document_mutations add constraint ${sql.identifier(constraintName)}
          check (id <> ${sql.raw(`'${rejectedMutation}'`)}::uuid) not valid`);
      try {
        const failed = await mutate();
        assert.equal(failed.statusCode, 500, failed.body);
      } finally {
        await db.execute(
          sql`alter table document_mutations drop constraint ${sql.identifier(constraintName)}`,
        );
      }
    };
    const beforeRecipeRollback = await document(recipeId);
    const recipeAudits = () =>
      db.execute(sql`select count(*)::int as count from audit_logs
        where shop_id=${shopId}::uuid and resource_id=${recipeId}::uuid and event_type='RECIPE_UPDATED'`);
    const auditCountBefore = (await recipeAudits())[0]?.count;
    const nameBefore = (
      await db.execute(sql`select name from recipes where id=${recipeId}::uuid`)
    )[0]?.name;
    await rejectReceipt(() =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/recipes/${recipeId}`,
        headers: {
          ...headers,
          'x-sync-id': rejectedMutation,
          'x-sync-version': String(beforeRecipeRollback.updatedAt + 100),
          'x-sync-base-version': String(beforeRecipeRollback.updatedAt),
        },
        payload: { name: 'Must roll back' },
      }),
    );
    assert.equal(
      (
        await db.execute(
          sql`select name from recipes where id=${recipeId}::uuid`,
        )
      )[0]?.name,
      nameBefore,
    );
    assert.equal(
      (await recipeAudits())[0]?.count,
      auditCountBefore,
      'rolled-back recipe edit emits no audit',
    );
    const ingredientsBefore = [
      ...(await db.execute(sql`select id,extracted_name,quantity,base_unit_amount
        from recipe_ingredients where recipe_id=${recipeId}::uuid order by id`)),
    ];
    await rejectReceipt(() =>
      app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${recipeId}/verify`,
        headers: {
          ...headers,
          'x-sync-id': rejectedMutation,
          'x-sync-version': String(beforeRecipeRollback.updatedAt + 100),
          'x-sync-base-version': String(beforeRecipeRollback.updatedAt),
        },
        payload: {
          ingredients: [
            {
              extractedName: 'Must roll back',
              rawMaterialName: 'Must roll back',
              quantity: 2,
              rawSrcUnit: 'kg',
              baseUnit: 'g',
              baseUnitAmount: 2000,
            },
          ],
        },
      }),
    );
    assert.equal(
      (
        await db.execute(
          sql`select status from recipes where id=${recipeId}::uuid`,
        )
      )[0]?.status,
      'unverified',
    );
    assert.deepEqual(
      [
        ...(await db.execute(sql`select id,extracted_name,quantity,base_unit_amount
        from recipe_ingredients where recipe_id=${recipeId}::uuid order by id`)),
      ],
      ingredientsBefore,
    );
    assert.equal(
      (await recipeAudits())[0]?.count,
      auditCountBefore,
      'rolled-back verification emits no audit',
    );
    await rejectReceipt(() =>
      mutateOrder('', rejectedMutation, orderVersion, orderPayload),
    );
    assert.equal(
      (
        await db.execute(
          sql`select count(*)::int as count from orders where shop_id=${shopId}::uuid`,
        )
      )[0]?.count,
      0,
    );
    assert.equal(
      (
        await db.execute(
          sql`select last_order_number from shops where id=${shopId}::uuid`,
        )
      )[0]?.last_order_number,
      0,
    );
    assert.equal((await audits()).length, 0);

    const createMutation = randomUUID();
    const created = await mutateOrder(
      '',
      createMutation,
      orderVersion,
      orderPayload,
    );
    assert.equal(created.statusCode, 201, created.body);
    const createdTotals = z
      .looseObject({
        netProfit: z.number(),
        profitMarginPercent: z.number(),
        totalAmount: z.number(),
      })
      .parse(readTestResponseField(created.json(), 'totals'));
    assert.ok(createdTotals.netProfit > 0);
    assert.ok(createdTotals.profitMarginPercent > 0);
    const admin = await buildSyncApplication(db, actor.shop, userId, 'admin');
    try {
      const replay = await admin.inject({
        method: 'POST',
        url: '/api/v1/orders',
        payload: orderPayload,
        headers: {
          ...headers,
          'x-sync-id': createMutation,
          'x-sync-version': String(orderVersion),
        },
      });
      assert.equal(replay.statusCode, 201, replay.body);
      assert.doesNotMatch(
        replay.body,
        /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
      );
      assert.equal(
        readTestResponseField(replay.json(), 'totals', 'totalAmount'),
        createdTotals.totalAmount,
      );
      assert.equal(
        readTestResponseField(replay.json(), 'order', 'id'),
        readTestResponseField(created.json(), 'order', 'id'),
      );
    } finally {
      await admin.close();
    }
    const conflictSnapshot = {
      order: z
        .looseObject({ id: z.string() })
        .parse(readTestResponseField(created.json(), 'order')),
      totals: createdTotals,
    };
    const createdOrderBase = (await document(conflictSnapshot.order.id))
      .updatedAt;
    await assert.rejects(
      sync.mutate(
        { ...actor, role: 'admin' },
        {
          action: { permission: 'orders.edit' },
          kind: 'order',
          documentId: conflictSnapshot.order.id,
          status: 200,
          method: 'PATCH',
          path: `/orders/${conflictSnapshot.order.id}`,
          body: undefined,
          mutationId: randomUUID(),
          version: createdOrderBase + 1,
          baseVersion: createdOrderBase,
          projectResponse: projectOrderResponse,
        },
        () =>
          asyncTestResult(() => {
            throw new AppError(409, 'CONFLICT', 'Order changed', {
              snapshot: conflictSnapshot,
            });
          }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.statusCode, 409);
        const details = JSON.stringify(error.details);
        assert.doesNotMatch(
          details,
          /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
        );
        assert.equal(
          readTestResponseField(
            error.details,
            'snapshot',
            'totals',
            'totalAmount',
          ),
          createdTotals.totalAmount,
        );
        return true;
      },
    );
    const createdOrderId = conflictSnapshot.order.id;
    assert.equal(
      readTestResponseField(created.json(), 'order', 'deliveryDate'),
      '2024-02-29',
    );
    assert.equal(
      readTestResponseField(created.json(), 'order', 'deliveryFee'),
      '0.00',
    );
    const downloaded = await app.inject({
      method: 'GET',
      url: `/api/v1/orders/${createdOrderId}`,
      headers: { ...headers, 'x-sync-snapshot': 'true' },
    });
    assert.equal(downloaded.statusCode, 200, downloaded.body);
    assert.equal(
      readTestResponseField(downloaded.json(), 'order', 'deliveryDate'),
      '2024-02-29',
    );
    assert.equal(
      readTestResponseField(
        downloaded.json(),
        'order',
        'items',
        0,
        'costComplete',
      ),
      true,
    );
    assert.equal(
      typeof readTestResponseField(downloaded.json(), 'syncVersion'),
      'number',
    );
    assert.ok(
      z
        .number()
        .parse(readTestResponseField(downloaded.json(), 'order', 'netProfit')) >
        0,
    );
    for (const role of ['admin', 'member'] satisfies ('admin' | 'member')[]) {
      const restricted = await buildSyncApplication(
        db,
        actor.shop,
        userId,
        role,
      );
      try {
        const snapshot = await restricted.inject({
          method: 'GET',
          url: `/api/v1/orders/${createdOrderId}`,
          headers: { ...headers, 'x-sync-snapshot': 'true' },
        });
        assert.equal(snapshot.statusCode, 200, snapshot.body);
        assert.equal(
          readTestResponseField(snapshot.json(), 'syncVersion'),
          readTestResponseField(downloaded.json(), 'syncVersion'),
        );
        assert.equal(
          readTestResponseField(snapshot.json(), 'order', 'totalAmount'),
          readTestResponseField(downloaded.json(), 'order', 'totalAmount'),
        );
        assert.deepEqual(
          readTestResponseField(snapshot.json(), 'order', 'paymentSummary'),
          readTestResponseField(downloaded.json(), 'order', 'paymentSummary'),
        );
        assert.doesNotMatch(
          snapshot.body,
          /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
        );
      } finally {
        await restricted.close();
      }
    }
    assert.deepEqual(
      (
        await mutateOrder('', createMutation, orderVersion, orderPayload)
      ).json(),
      created.json(),
    );
    assert.deepEqual(
      (await audits()).map((row) => row.event_type),
      ['ORDER_CREATED'],
    );
    const orderState = () =>
      db.execute(
        sql`select status from orders where id=${createdOrderId}::uuid`,
      );

    const archiveRecipe = (
      recipe: string,
      id: string,
      base: number,
      revision: number,
    ) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/recipes/${recipe}/archive`,
        headers: {
          ...headers,
          'x-sync-id': id,
          'x-sync-version': String(revision),
          'x-sync-base-version': String(base),
        },
      });
    const referencedVersion = (await document(orderRecipeId)).updatedAt;
    const archiveReferenced = await archiveRecipe(
      orderRecipeId,
      randomUUID(),
      referencedVersion,
      referencedVersion + 1,
    );
    assert.equal(archiveReferenced.statusCode, 200, archiveReferenced.body);
    const retainedOrder = await app.inject({
      method: 'GET',
      url: `/api/v1/orders/${createdOrderId}`,
      headers,
    });
    assert.equal(retainedOrder.statusCode, 200, retainedOrder.body);
    assert.deepEqual(
      readTestResponseField(retainedOrder.json(), 'order', 'items'),
      readTestResponseField(downloaded.json(), 'order', 'items'),
    );
    const unavailable = await mutateOrder(
      '',
      randomUUID(),
      orderVersion + 10,
      orderPayload,
    );
    assert.equal(unavailable.statusCode, 409, unavailable.body);
    assert.equal(
      readTestResponseField(unavailable.json(), 'error', 'code'),
      'NO_AVAILABLE_ITEMS',
    );

    const verify = (id: string) =>
      mutateOrder(
        `/${createdOrderId}/verify`,
        id,
        orderVersion + 100,
        undefined,
        createdOrderBase,
      );
    await rejectReceipt(() => verify(rejectedMutation));
    assert.equal((await orderState())[0]?.status, 'processing');
    assert.deepEqual(
      (await audits()).map((row) => row.event_type),
      ['ORDER_CREATED'],
    );
    const verifyMutation = randomUUID();
    const verified = await verify(verifyMutation);
    assert.equal(verified.statusCode, 200, verified.body);
    assert.deepEqual((await verify(verifyMutation)).json(), verified.json());
    const member = await buildSyncApplication(db, actor.shop, userId, 'member');
    try {
      const replay = await member.inject({
        method: 'POST',
        url: `/api/v1/orders/${createdOrderId}/verify`,
        headers: {
          ...headers,
          'x-sync-id': verifyMutation,
          'x-sync-version': String(orderVersion + 100),
          'x-sync-base-version': String(createdOrderBase),
        },
      });
      assert.equal(replay.statusCode, 403, replay.body);
      assert.doesNotMatch(
        replay.body,
        /"(?:netProfit|appliedProfitMargin|totalCost|unitCost)"\s*:/,
      );
      const createReplay = await member.inject({
        method: 'POST',
        url: '/api/v1/orders',
        payload: orderPayload,
        headers: {
          ...headers,
          'x-sync-id': createMutation,
          'x-sync-version': String(orderVersion),
        },
      });
      assert.equal(createReplay.statusCode, 201, createReplay.body);
      assert.doesNotMatch(
        createReplay.body,
        /"(?:netProfit|profitMarginPercent|appliedProfitMargin|totalCost|unitCost)"\s*:/,
      );
      assert.equal(
        readTestResponseField(createReplay.json(), 'order', 'id'),
        createdOrderId,
      );
    } finally {
      await member.close();
    }
    assert.deepEqual(
      (await audits()).map((row) => row.event_type),
      ['ORDER_CREATED', 'ORDER_DELIVERED'],
    );

    const undo = await mutateOrder(
      `/${createdOrderId}/undo-delivery`,
      randomUUID(),
      orderVersion + 200,
      { confirmedMarkedByMistake: true },
      orderVersion + 100,
    );
    assert.equal(undo.statusCode, 200, undo.body);
    const cancel = (id: string) =>
      mutateOrder(
        `/${createdOrderId}/cancel`,
        id,
        orderVersion + 300,
        { madeItems: false, stockItems: [] },
        z.number().parse(readTestResponseField(undo.json(), 'syncVersion')),
      );
    await rejectReceipt(() => cancel(rejectedMutation));
    assert.equal((await orderState())[0]?.status, 'processing');
    const beforeCancelAudits = [
      'ORDER_CREATED',
      'ORDER_DELIVERED',
      'ORDER_DELIVERY_UNDONE',
    ];
    assert.deepEqual(
      (await audits()).map((row) => row.event_type),
      beforeCancelAudits,
    );
    const cancelMutation = randomUUID();
    const cancelled = await cancel(cancelMutation);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.deepEqual(cancelled.json(), {
      outcome: 'deleted',
      orderId: createdOrderId,
    });
    assert.deepEqual((await cancel(cancelMutation)).json(), cancelled.json());
    assert.equal((await document(createdOrderId)).deleted, true);
    assert.deepEqual(
      (await audits()).map((row) => row.event_type),
      [...beforeCancelAudits, 'ORDER_CANCELLED'],
    );

    const beforeArchive = (await document(recipeId)).updatedAt;
    assert.ok(beforeArchive > beforeShopChange);
    const archiveId = randomUUID();
    const archivedVersion = beforeArchive + 100;
    const archived = await archiveRecipe(
      recipeId,
      archiveId,
      beforeArchive,
      archivedVersion,
    );
    assert.equal(archived.statusCode, 200, archived.body);
    assert.deepEqual(archived.json(), { ok: true });
    assert.deepEqual(
      (
        await archiveRecipe(recipeId, archiveId, beforeArchive, archivedVersion)
      ).json(),
      archived.json(),
    );
    assert.deepEqual(await document(recipeId), {
      kind: 'recipe',
      id: recipeId,
      updatedAt: archivedVersion,
      deleted: false,
    });
    assert.deepEqual(
      (
        await archiveRecipe(
          recipeId,
          randomUUID(),
          archivedVersion,
          archivedVersion + 100,
        )
      ).json(),
      archived.json(),
    );
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/recipes/${recipeId}`,
      headers: { ...headers, 'x-sync-snapshot': 'true' },
    });
    assert.equal(snapshot.statusCode, 200, snapshot.body);
    assert.equal(
      readTestResponseField(snapshot.json(), 'syncVersion'),
      archivedVersion + 100,
    );
    assert.equal(
      readTestResponseField(snapshot.json(), 'recipe', 'isActive'),
      false,
    );
    assert.equal(
      readTestResponseField(
        snapshot.json(),
        'recipe',
        'costing',
        'ingredients',
        0,
        'extractedName',
      ),
      'Flour',
    );
    assert.equal(
      readTestResponseField(
        (
          await patch('Stale edit', archivedVersion - 50, archivedVersion)
        ).json(),
        'syncConflict',
      ),
      true,
    );
    const { presignDocument, completeDocument } = await import(
      '../src/lib/mediaUploads.js'
    );
    const uploadId = randomUUID();
    const services = {
      db,
      createPresignedUploadUrl: () =>
        Promise.resolve('https://storage.example/upload'),
      getObjectMetadata: () =>
        Promise.resolve({
          byteSize: 4,
          contentType: 'image/png',
        }),
      enqueueMediaJob: () =>
        Promise.resolve({ queued: true, jobId: `upload-${uploadId}` }),
    };
    const uploadInput = {
      body: {
        clientRequestId: uploadId,
        kind: 'receipt',
        sources: [
          {
            originalFilename: 'local.png',
            contentType: 'image/png',
            byteSize: 4,
          },
        ],
      },
      shopId,
      userId,
      currency: 'USD',
      role: 'owner' as const,
    };
    const upload = await presignDocument(services, uploadInput);
    assert.equal(upload.receiptId, uploadId);
    assert.equal(
      (await presignDocument(services, uploadInput)).receiptId,
      uploadId,
    );
    const completion = { body: { uploadId }, shopId, role: uploadInput.role };
    assert.equal((await completeDocument(services, completion)).queued, true);
    assert.equal((await completeDocument(services, completion)).queued, true);
    const count = await db.execute(
      sql`select count(*)::int as count from receipts where id=${uploadId}::uuid`,
    );
    assert.equal(count[0]?.count, 1);
    const receiptVersion = (await document(uploadId)).updatedAt;
    const cleanupCount = () =>
      db.execute(
        sql`select count(*)::int as count from storage_object_deletions where shop_id=${shopId}::uuid`,
      );
    const beforeCleanup = (await cleanupCount())[0]?.count;
    const deleteId = randomUUID();
    const removeReceipt = () =>
      app.inject({
        method: 'DELETE',
        url: `/api/v1/receipts/${uploadId}`,
        headers: {
          ...headers,
          'x-sync-id': deleteId,
          'x-sync-version': String(receiptVersion + 100),
        },
      });
    assert.equal((await removeReceipt()).statusCode, 404);
    assert.equal((await removeReceipt()).statusCode, 404);
    assert.equal(
      (
        await db.execute(
          sql`select count(*)::int as count from receipts where id=${uploadId}::uuid`,
        )
      )[0]?.count,
      1,
    );
    assert.equal(
      (
        await db.execute(
          sql`select count(*)::int as count from media_uploads where id=${uploadId}::uuid`,
        )
      )[0]?.count,
      1,
    );
    assert.equal((await cleanupCount())[0]?.count, beforeCleanup);
    // Shop deletion cascades without trying to recreate a tombstone for a removed shop.
    await db.execute(
      sql`insert into receipts(shop_id) values (${shopId}::uuid)`,
    );
  } finally {
    await app.close();
    await db.execute(
      sql`delete from storage_object_deletions where shop_id=${shopId}::uuid`,
    );
    await db.execute(
      sql`delete from shops where id in (${shopId}::uuid, ${foreignShopId}::uuid)`,
    );
    await db.execute(sql`delete from public.users where id=${userId}::uuid`);
    await connection.end({ timeout: 5 });
  }
});
