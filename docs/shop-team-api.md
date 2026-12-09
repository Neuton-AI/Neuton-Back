# Shop team API

`GET /api/v1/session` returns `memberships` with `shop`, `role` and `permissions` for each shop the signed-in account belongs to. The server derives the effective action keys independently for each membership. The endpoint requires the session cookie, works without `X-Shop-Id` and returns `Cache-Control: no-store`. Accounts with zero shops receive an empty membership array.

Memberships with `settings.view` receive full shop configuration. Other memberships receive the operating defaults `id`, `name`, `currency`, `timezone` and `deliveryBaseFee`. Full settings require `settings.view` on `GET /api/v1/shop`. Updates require `settings.edit` on `PATCH /api/v1/shop`. Every membership includes its effective `permissions` array, and clients validate the grant contract strictly.

Team routes use the cookie session and the `X-Shop-Id` header to select the shop. Writes require the session's CSRF proof. Team responses use `Cache-Control: no-store`.

| Method and path | Behavior |
| --- | --- |
| `GET /api/v1/shop/team/members` | All three roles have `team.view`. Returns `{ members }` for the selected shop, including the Owner. Rows have a membership `id`, nullable `fullName`, `email`, and `role`. |
| `PATCH /api/v1/shop/team/members/:membershipId` | Owner only. Accepts `{ role }` with `member` or `admin` and returns `204`. Repeating the current role has no effect. |
| `DELETE /api/v1/shop/team/members/:membershipId` | Owner can revoke a Member or Admin. Admin can revoke a Member. Returns `204` and revokes membership in the selected shop. |
| `POST /api/v1/shop/team/accounts/search` | Owner and Admin can search. Accepts `{ query, page }` and returns `200` with `{ accounts, page, pageCount }`. A trimmed nonblank query matches literal parts of full names and emails case-insensitively. `page` defaults to 1. Results are ordered by email with up to four accounts per page. |
| `GET /api/v1/shop/team/invitations` | Owner and Admin can list both offered roles. Returns `{ invitations }` containing pending invitations for the selected shop, newest first. |
| `POST /api/v1/shop/team/invitations` | Owner can offer either role. Admin can offer `member`. Accepts `{ recipientId, offeredRole }` for an existing account and returns `201` with `{ invitation }`. |
| `DELETE /api/v1/shop/team/invitations/:invitationId` | Owner can cancel either offered role. Admin can cancel a pending invitation offering Member. Returns `204`. |

Role changes and removals use the target's current stored role. The Owner row is display-only. A caller with a relevant management grant receives `404` for Owner, missing or out-of-shop membership IDs. A missing grant for the requested action returns `403`. Cancellation uses the stored offered role regardless of who sent the invitation. [Route permission inventory](shop-permission-routes.md)

Each outgoing invitation contains `id`, `recipientId`, `offeredRole`, `fullName`, `email`, and ISO `createdAt`. `fullName` can be `null`. Sending returns `409` if the account already belongs to the selected shop or has a pending invitation there. Sending an invitation leaves shop membership unchanged.

Each search account contains `id`, nullable `fullName`, `email`, and the selected shop's `eligibility` (`eligible`, `member`, or `pending`). Submit the search term in the JSON body so it stays out of URL logging. An empty result page reports `pageCount: 0`.

Inbox routes use the cookie session and work for accounts with zero shops. Writes require the session's CSRF proof. Responses use `Cache-Control: no-store`.

| Method and path | Behavior |
| --- | --- |
| `GET /api/v1/shop-invitations` | Returns `{ invitations }` with the signed-in account's pending invitations, newest first. Each entry contains `id`, `shopId`, `shopName`, `offeredRole`, ISO `createdAt`, and nullable ISO `readAt`. |
| `GET /api/v1/shop-invitations/events` | Account-scoped SSE. Sends an empty `invitations-changed` event on connect and after a new invitation to this account is committed. The client refreshes the inbox for details. |
| `POST /api/v1/shop-invitations/read` | Accepts `{ invitationIds }` with 1–100 displayed invitation IDs. Stamps currently unread pending invitations belonging to the signed-in account. Returns `204` for any valid batch, including repeated, resolved, unknown, or out-of-scope IDs. |
| `POST /api/v1/shop-invitations/:invitationId/accept` | Grants the stored role and returns `200` with `{ membership: { shopId, role } }`. |
| `POST /api/v1/shop-invitations/:invitationId/decline` | Declines the invitation and returns `204`. |

Accept, decline, and cancel return `404` for an invitation outside the caller's scope and `409` when a scoped invitation has already been resolved. Acceptance commits the invitation and membership together.
