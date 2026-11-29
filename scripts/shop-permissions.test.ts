import './support/testEnv.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { AppModule } from '../src/app.js';
import type { ShopRole } from '../src/db/schema/enums.js';
import type { ActorContext } from '../src/modules/identity/contracts.js';
import type { SyncMutation } from '../src/modules/sync/contracts.js';
import type { SyncPersistence } from '../src/modules/sync/sync.persistence.js';
import { SyncService } from '../src/modules/sync/sync.service.js';
import {
  getShopPermissions,
  hasShopPermission,
  requireShopPermission,
  type ShopPermission,
} from '../src/modules/identity/authorization.js';

// Approved policy fixture. Decision columns are Member, Admin, and Owner.
const matrix = [
  ['orders.view', true, true, true],
  ['orders.view_profit', false, false, true],
  ['orders.create', true, true, true],
  ['orders.edit', true, true, true],
  ['orders.mark_delivered', false, true, true],
  ['orders.undo_delivery', false, true, true],
  ['orders.cancel', false, true, true],
  ['recipes.view', true, true, true],
  ['recipes.create', false, true, true],
  ['recipes.edit', false, true, true],
  ['recipes.verify', false, true, true],
  ['recipes.archive', false, true, true],
  ['receipts.view', true, true, true],
  ['receipts.upload', true, true, true],
  ['receipts.edit_draft', false, true, true],
  ['receipts.verify', false, true, true],
  ['inventory.view', true, true, true],
  ['inventory.adjust', false, true, true],
  ['payments.view', true, true, true],
  ['payments.record', true, true, true],
  ['payments.record_refund', false, true, true],
  ['dashboard.view_financials', false, false, true],
  ['settings.view', false, true, true],
  ['settings.edit', false, false, true],
  ['team.view', true, true, true],
  ['team.view_invitations', false, true, true],
  ['team.invite_member', false, true, true],
  ['team.invite_admin', false, false, true],
  ['team.cancel_member_invitation', false, true, true],
  ['team.cancel_admin_invitation', false, false, true],
  ['team.promote_member', false, false, true],
  ['team.demote_admin', false, false, true],
  ['team.remove_member', false, true, true],
  ['team.remove_admin', false, false, true],
] as const satisfies readonly (readonly [ShopPermission, boolean, boolean, boolean])[];

const roles = ['member', 'admin', 'owner'] as const;
const grantCounts = { member: 10, admin: 26, owner: 34 };

test('matches all 102 approved role and action decisions', () => {
  assert.equal(new Set(matrix.map(([permission]) => permission)).size, 34);
  for (const [index, role] of roles.entries()) {
    const decisionColumn = (index + 1) as 1 | 2 | 3;
    const expected = matrix.filter((row) => row[decisionColumn]).map(([permission]) => permission);
    assert.equal(expected.length, grantCounts[role]);
    assert.deepEqual([...getShopPermissions(role)].sort(), expected.sort());

    for (const row of matrix) {
      const [permission] = row;
      const granted = row[decisionColumn];
      assert.equal(hasShopPermission(role, permission), granted, `${role}: ${permission}`);
      if (granted) {
        assert.doesNotThrow(() => requireShopPermission({ role }, permission));
      } else {
        assert.throws(() => requireShopPermission({ role }, permission), { statusCode: 403, code: 'FORBIDDEN' });
      }
    }
  }
});

test('denies unknown actions, unknown roles, and missing memberships', () => {
  const unknownPermission = 'orders.unapproved' as ShopPermission;
  for (const role of roles) {
    assert.equal(hasShopPermission(role, unknownPermission), false);
    assert.throws(() => requireShopPermission({ role }, unknownPermission), { statusCode: 403 });
  }

  for (const role of ['unknown', 'constructor', '__proto__']) {
    assert.deepEqual(getShopPermissions(role), []);
    assert.equal(hasShopPermission(role, 'orders.view'), false);
    assert.throws(() => requireShopPermission({ role: role as ShopRole }, 'orders.view'), { statusCode: 403 });
  }

  assert.deepEqual(getShopPermissions(undefined), []);
  assert.throws(() => requireShopPermission(undefined, 'orders.view'), { statusCode: 403 });
});

test('sync requires a named grant before executing or looking up a mutation', async () => {
  const actor = { role: 'owner' } as ActorContext;
  const input: Omit<SyncMutation, 'action'> = {
    kind: 'recipe', documentId: null, method: 'PATCH', path: '/recipes', body: {}, status: 200,
    mutationId: undefined, version: undefined,
  };
  const sync = new SyncService({
    mutate: async () => assert.fail('Denied mutations must not reach persistence'),
    documents: async () => [],
    version: async () => undefined,
  } as unknown as SyncPersistence);
  const write = async () => assert.fail('Denied mutations must not run the operation');

  for (const action of [undefined, { permission: 'recipes.unapproved' }]) {
    await assert.rejects(sync.mutate(actor, { ...input, action } as SyncMutation, write), { statusCode: 403 });
    await assert.rejects(sync.mutate(actor, {
      ...input, action, mutationId: 'f6a60110-a169-459d-8fab-1723717f2270', version: 1,
    } as SyncMutation, write), { statusCode: 403 });
  }
});

test('the permission inventory covers the public application routes and links to tests', () => {
  const routes: string[] = [];
  const modules = new Set<Type<unknown>>();
  function collectRoutes(module: Type<unknown>) {
    if (modules.has(module)) return;
    modules.add(module);
    const controllers: Type<unknown>[] = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module) ?? [];
    for (const controller of controllers) {
      const prefix: string = Reflect.getMetadata(PATH_METADATA, controller);
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(controller.prototype))) {
        if (typeof descriptor.value !== 'function') continue;
        const method: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, descriptor.value);
        if (method === undefined) continue;
        const path: string = Reflect.getMetadata(PATH_METADATA, descriptor.value);
        const fullPath = `/${[prefix, path].join('/').split('/').filter(Boolean).join('/')}`;
        if (fullPath === '/health' || fullPath.startsWith('/api/v1/auth/')) continue;
        routes.push(`${RequestMethod[method]} ${fullPath}`);
      }
    }
    const imports: Type<unknown>[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? [];
    for (const imported of imports) collectRoutes(imported);
  }
  collectRoutes(AppModule);

  const inventoryUrl = new URL('../docs/shop-permission-routes.md', import.meta.url);
  const inventory = readFileSync(inventoryUrl, 'utf8');
  const rows = [...inventory.matchAll(/^\| `([A-Z]+ \/api\/v1\/[^\x60]+)` \| ([^|]+) \| ([^|]+) \|$/gm)];
  assert.deepEqual(rows.map(([, route]) => route).sort(), routes.sort());

  for (const [, route, policy, evidence] of rows) {
    assert.ok(policy?.trim(), `${route} needs a policy or workflow effect`);
    assert.ok(evidence, `${route} needs test evidence`);
    const paths = [...evidence.matchAll(/\]\((\.\.\/scripts\/[^)]+\.test\.ts)\)/g)];
    assert.ok(paths.length, `${route} needs a test reference`);
    for (const [, path] of paths) {
      assert.ok(path && existsSync(new URL(path, inventoryUrl)), `${route} references missing test ${path}`);
    }
  }
  for (const [permission] of matrix) {
    assert.ok(inventory.includes(`\`${permission}\``), `Missing policy mapping for ${permission}`);
  }
});
