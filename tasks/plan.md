# Implementation Plan: Audit Log Event Catalog & Self-Service Leave Shop

[Specification](../docs/spec/SPEC-audit-log-events-and-leave-shop.md) · [Task checklist](todo.md) · [Issue #323](https://github.com/Neuton-AI/Neuton-Back/issues/323)

## Overview

Clean up and complete the `audit_logs` event catalog in `Neuton-Back` (20 active events, 0 dead events) to prepare for the upcoming shop activity/audit logs board, and deliver full-stack self-service "leave shop" functionality for non-owner shop members (`member` and `admin`) across `Neuton-Back` and `Neuton-Front`.

## Architecture Decisions

- **No DB migration or backfill:** `audit_logs.event_type` is `text`, so updating the TypeScript `AuditEvent` union requires zero database migrations and no mutation of historical rows.
- **Atomic audit writes for transactional mutations:** `recordPayment`, `recordRefund`, and `leaveShop` all run inside database transactions and pass the transaction handle (`tx` / `this.transaction`) to `recordAudit`, guaranteeing no orphaned audit rows on rollback.
- **Owner leave guardrail:** `POST /api/v1/shop/team/leave` rejects `owner` actors with `403 Forbidden` because every shop must retain its owner (ownership transfer is out of scope).
- **Frontend danger-zone symmetry:** `ShopSettingsPage` renders "Leave shop" for non-owners (`!canDelete`) in the same position/pattern as "Delete shop" for owners, using a simple confirmation dialog (`LeaveShopDialog`, Cancel / Leave without typing the shop name) and reusing `restoreSession()` on success to switch to another shop or the no-shop state.
- **Separate Git commits per repo:** `Neuton-Back` and `Neuton-Front` are independent Git repositories; backend and frontend changes are verified and committed separately. (Note: `Neuton-Front/tasks/plan.md` has active unrelated tasks, so this cross-repo plan lives solely in `Neuton-Back/tasks/`.)

## Dependency Graph

```text
Task 1: Update AuditEvent union (add 6, remove 7)
   │
   ├── Task 2: Recipe & Receipt verification events (RECIPE_VERIFIED, RECEIPT_VERIFIED)   [parallelizable]
   ├── Task 3: Order payment & refund events (DEPOSIT, PAYMENT, REFUNDED)                 [parallelizable]
   └── Task 4: Backend leave-shop endpoint & SHOP_MEMBER_LEFT                             [parallelizable]
           │
           └── Task 5: Frontend leave-shop API hook, LeaveShopDialog & ShopSettingsPage UI
                   │
                   └── Task 6: Cross-repo verification (Neuton-Back + Neuton-Front)
```

## Task List

### Phase 1: Foundation
- [x] **Task 1:** Update `AuditEvent` union in `Neuton-Back/src/lib/audit.ts` (add 6 new events, remove 7 unused/replaced events)

### Phase 2: Backend Audit Events & Leave-Shop API
- [x] **Task 2:** Emit `RECIPE_VERIFIED` and `RECEIPT_VERIFIED` in verification services + tests
- [x] **Task 3:** Emit `ORDER_DEPOSIT_RECEIVED`, `ORDER_PAYMENT_RECEIVED`, and `ORDER_REFUNDED` in `orders.service.ts` + tests
- [x] **Task 4:** Implement `POST /api/v1/shop/team/leave` and `leaveShop()` emitting `SHOP_MEMBER_LEFT` + tests

### Checkpoint: Backend Complete
- [x] `Neuton-Back`: focused tests, `npm run check:all`, and `npm run verify` pass

### Phase 3: Frontend Leave-Shop UI
- [x] **Task 5:** Implement `useLeaveShop`, `LeaveShopDialog`, MSW handler, and `ShopSettingsPage` non-owner danger zone + component tests

### Checkpoint: Complete
- [x] `Neuton-Front`: `ShopSettingsPage.test.tsx`, `npm run check:all`, and `npm run verify` pass
- [x] `Neuton-Back` + `Neuton-Front` diffs reviewed against `SPEC-audit-log-events-and-leave-shop.md`

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Existing tests assert `RECEIPT_PROCESSED` or `RECIPE_UPDATED` for verification | Medium | Update affected assertions in `scripts/nest-catalog.test.ts` / `scripts/receipts.test.ts` during Task 1–2 and run full `npm test`. |
| `recordPayment` / `recordRefund` audit write runs outside the DB transaction or fails on rollback | High | Pass `this.transaction` directly to `recordAudit(..., this.transaction)` and test that rejected payments/refunds write zero audit rows. |
| Race condition if a member is removed concurrently while leaving | Low | Lock acting membership via `lockActingMembership(tx, actor)` inside the transaction, matching `removeMember` and `changeRole`. |
| Stale active shop in `Neuton-Front` after leaving | Medium | Call `restoreSession()` on mutation success (matching `useDeleteShop`) and navigate to `/settings` with `{ replace: true }`. |

## Open Questions

None — all decisions resolved in [SPEC-audit-log-events-and-leave-shop.md](../docs/spec/SPEC-audit-log-events-and-leave-shop.md).
