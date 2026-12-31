# Implementation Checklist: Audit Log Event Catalog & Self-Service Leave Shop

[Implementation plan](plan.md) · [Specification](../docs/spec/SPEC-audit-log-events-and-leave-shop.md) · [Issue #323](https://github.com/Neuton-AI/Neuton-Back/issues/323)

---

## Task 1: Update `AuditEvent` union in `Neuton-Back/src/lib/audit.ts`

**Description:** Update the `AuditEvent` union type to add the 6 new events (`RECIPE_VERIFIED`, `RECEIPT_VERIFIED`, `ORDER_DEPOSIT_RECEIVED`, `ORDER_PAYMENT_RECEIVED`, `ORDER_REFUNDED`, `SHOP_MEMBER_LEFT`) and remove the 7 unused/replaced literals (`RECEIPT_PROCESSED`, `RECIPE_DELETED`, `RECEIPT_UPLOAD`, `RECEIPT_DELETED`, `INVENTORY_UPDATED`, `PASSWORD_CHANGED`, `TWO_FACTOR_CHANGED`). Confirm no stale references remain outside `receipts.service.ts` (updated in Task 2).

**Acceptance criteria:**
- [ ] `AuditEvent` in `Neuton-Back/src/lib/audit.ts` contains exactly the 20 active events from the spec.
- [ ] None of the 7 removed literals appear anywhere in `Neuton-Back/src/` (except `RECEIPT_PROCESSED` in `receipts.service.ts` until Task 2).

**Verification:**
- [ ] `git grep` for the 6 unused literals across `Neuton-Back/src/` returns 0 matches.
- [ ] Note: full `npm run typecheck` will pass immediately after Task 2 replaces `RECEIPT_PROCESSED`.

**Dependencies:** None

**Files likely touched:**
- `Neuton-Back/src/lib/audit.ts`

**Estimated scope:** XS (1 file)

---

## Task 2: Emit `RECIPE_VERIFIED` and `RECEIPT_VERIFIED` in verification flows

**Description:** Switch `verifyRecipe()` in `recipe.service.ts` from `RECIPE_UPDATED` (`metadata: { action: 'verify' }`) to `RECIPE_VERIFIED`, and switch `verify()` in `receipts.service.ts` from `RECEIPT_PROCESSED` to `RECEIPT_VERIFIED` (keeping `{ accepted, rejected }` metadata). Update and add unit tests asserting the exact emitted event types.

**Acceptance criteria:**
- [ ] `RecipeService.verifyRecipe` records `RECIPE_VERIFIED` with `resourceId: id` and no `action: 'verify'` metadata workaround.
- [ ] `ReceiptsService.verify` records `RECEIPT_VERIFIED` with `resourceId: id` and `metadata: { accepted, rejected }`.
- [ ] Zero references to `RECEIPT_PROCESSED` remain in `Neuton-Back/src/` or `Neuton-Back/scripts/`.

**Verification:**
- [ ] Tests pass: `npx --no-install tsx --tsconfig tsconfig.test.json --import ./scripts/support/testEnv.ts --test scripts/nest-catalog.test.ts scripts/receipts.test.ts`
- [ ] Type-check passes: `npm run typecheck && npm run typecheck:test`

**Dependencies:** Task 1

**Files likely touched:**
- `Neuton-Back/src/modules/recipes/recipe.service.ts`
- `Neuton-Back/src/modules/receipts/receipts.service.ts`
- `Neuton-Back/scripts/nest-catalog.test.ts`
- `Neuton-Back/scripts/receipts.test.ts`

**Estimated scope:** S–M (4 files)

---

## Task 3: Emit order payment & refund audit events

**Description:** Record `ORDER_DEPOSIT_RECEIVED` (`input.kind === 'deposit'`), `ORDER_PAYMENT_RECEIVED` (`input.kind === 'payment'`), and `ORDER_REFUNDED` (`recordRefund`) inside the existing payment/refund transactions in `orders.service.ts` with amount and timestamp metadata. Add tests verifying atomic audit writes on success and no audit writes on rejected/failed operations.

**Acceptance criteria:**
- [ ] `OrdersService.recordPayment` with `kind: 'deposit'` writes `ORDER_DEPOSIT_RECEIVED` inside `this.transaction` with `{ kind, amount, occurredAt }`.
- [ ] `OrdersService.recordPayment` with `kind: 'payment'` writes `ORDER_PAYMENT_RECEIVED` inside `this.transaction` with `{ kind, amount, occurredAt }`.
- [ ] `OrdersService.recordRefund` writes `ORDER_REFUNDED` inside `this.transaction` with `{ amount, occurredAt }`.
- [ ] Rejected payments/refunds (e.g., wrong order status or exceeding balance) do not write audit rows.

**Verification:**
- [ ] Tests pass: `npm run test:postgres -- scripts/order-payments.integration.test.ts scripts/order-refunds.integration.test.ts`
- [ ] Type-check passes: `npm run typecheck && npm run typecheck:test`

**Dependencies:** Task 1

**Files likely touched:**
- `Neuton-Back/src/modules/orders/orders.service.ts`
- `Neuton-Back/scripts/order-payments.integration.test.ts`
- `Neuton-Back/scripts/order-refunds.integration.test.ts`

**Estimated scope:** M (3 files)

---

## Task 4: Implement backend `POST /api/v1/shop/team/leave` and `SHOP_MEMBER_LEFT`

**Description:** Add self-service leave-shop support in `ShopTeamController` and `ShopTeamService`. Inside a transaction, lock the acting membership, reject `owner` with `403 Forbidden`, delete the acting `shop_members` row, and record `SHOP_MEMBER_LEFT` with `{ memberUserId, previousRole }`. Emit `this.events.changed(actor.shop.id)` after commit. Add integration tests covering `member`, `admin`, and `owner` actors.

**Acceptance criteria:**
- [ ] `POST /api/v1/shop/team/leave` returns `204` (`Cache-Control: no-store`) for `member` and `admin`.
- [ ] Membership row is deleted and `SHOP_MEMBER_LEFT` is recorded atomically in `audit_logs`.
- [ ] `this.events.changed(actor.shop.id)` is called after commit.
- [ ] Calling `POST /api/v1/shop/team/leave` as `owner` returns `403` with membership intact and no audit row written.

**Verification:**
- [ ] Tests pass: `npm run test:postgres -- scripts/shop-invitations.integration.test.ts`
- [ ] Type-check passes: `npm run typecheck && npm run typecheck:test`

**Dependencies:** Task 1

**Files likely touched:**
- `Neuton-Back/src/modules/shops/shop-team.controller.ts`
- `Neuton-Back/src/modules/shops/shop-team.service.ts`
- `Neuton-Back/scripts/shop-invitations.integration.test.ts`

**Estimated scope:** M (3 files)

---

## Checkpoint: Backend Complete (After Tasks 1–4)
- [ ] `Neuton-Back`: `npm run check:all` passes (Biome, ESLint, typecheck, strict typecheck, Knip)
- [ ] `Neuton-Back`: `npm run verify` passes (typecheck, test, build)
- [ ] `git grep` confirms all 20 `AuditEvent` literals are emitted in `src/` and all 7 removed literals have 0 matches

---

## Task 5: Implement frontend "Leave shop" flow in `Neuton-Front`

**Description:** Add `useLeaveShop` mutation in `shopTeamApi.ts` calling `POST /api/v1/shop/team/leave` and invoking `restoreSession()` on success. Create a simple `LeaveShopDialog` confirmation modal (Cancel / Leave, no shop-name typing) and wire a non-owner "Leave shop" danger-zone section into `ShopSettingsPage` and `ShopSettingsPage.module.ts`. Add MSW handler and component tests covering owner vs non-owner visibility, confirm flow, navigation to `/settings`, and inline error handling.

**Acceptance criteria:**
- [ ] Non-owners (`member` / `admin`) see the "Leave shop" danger-zone section in `ShopSettingsPage` and do not see "Delete shop".
- [ ] Owners see "Delete shop" and do not see "Leave shop".
- [ ] Clicking "Leave" opens `LeaveShopDialog` with the shop name and simple Cancel / Leave buttons.
- [ ] Confirming sends `POST /api/v1/shop/team/leave`, triggers `restoreSession()`, closes the dialog, and navigates to `/settings` (`replace: true`).
- [ ] Request failure renders an inline error inside `LeaveShopDialog` without closing it.

**Verification:**
- [ ] Tests pass: `npx vitest run src/pages/SettingsPage/tests/ShopSettingsPage.test.tsx`
- [ ] Build & checks pass: `npm run check:tokens && npm run typecheck`

**Dependencies:** Task 4 (API contract `POST /api/v1/shop/team/leave`)

**Files likely touched:**
- `Neuton-Front/src/features/shops/shopTeamApi.ts`
- `Neuton-Front/src/pages/SettingsPage/components/LeaveShopDialog.tsx`
- `Neuton-Front/src/pages/SettingsPage/components/ShopSettingsPage.tsx`
- `Neuton-Front/src/pages/SettingsPage/components/ShopSettingsPage.module.ts`
- `Neuton-Front/src/test/mocks/handlers/shops.handlers.ts`
- `Neuton-Front/src/pages/SettingsPage/tests/ShopSettingsPage.test.tsx`

**Estimated scope:** M (6 files — 1 new dialog component + 5 targeted edits)

---

## Checkpoint: Complete (After Task 5)
- [ ] `Neuton-Front`: `npm run check:all` and `npm run verify` pass
- [ ] `Neuton-Back`: `npm run check:all` and `npm run verify` pass
- [ ] All success criteria in `SPEC-audit-log-events-and-leave-shop.md` verified
- [ ] Ready for review / separate commits in `Neuton-Back` and `Neuton-Front`
