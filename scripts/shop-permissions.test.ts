import assert from 'node:assert/strict';
import test from 'node:test';
import type { ShopRole } from '../src/db/schema/enums.js';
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
