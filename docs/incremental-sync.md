# Shop document sync

`POST /api/v1/sync/changes` uses the normal shop and session authorization. Start with an empty request for an initial snapshot of receipt, recipe, and order metadata. On later checks, send `cursor` and `accessKey` from the last completed sync. Revisions are decimal strings to preserve PostgreSQL bigint precision.

A `changes` response includes `documents`, `kinds`, `cursor`, `accessKey`, and `page`. When `page` is present, send it back with the original request cursor and the returned access key. Each page has up to 500 documents. Download documents through the permission-filtered snapshot endpoints and apply deletion markers locally. Persist the cursor only after the final page and its downloads have been applied. The offline mutation queue continues to use per-document base versions.

The database updates `shops.sync_revision` and stamps `document_versions.change_revision` in the same transaction as the document change. The shop row serializes revision allocation with commits. A page reads the current shop revision and matching document rows from the same snapshot. A row updated past a paginated response's revision limit can move out of that response and returns on the next check. Deletion markers stay in the version table while the shop exists, so cursors have no time-based expiry.

The access key is derived from the current membership and permission grants. A mismatched key or a cursor ahead of the shop yields `reset`. Refresh the session, clear cached data outside the new access scope, and request a fresh snapshot. Complete loss of shop access returns `403` and causes the client to remove the local shop partition after session refresh.

The existing shop SSE stream sends reconcile hints on reconnect and after committed document changes. A committed role change signals the affected member's open streams without waiting for a document edit. Apply migration `0056_incremental_shop_sync.sql` and deploy the backend before deploying the frontend that uses `/sync/changes`. A frontend rollback can still use `/sync/check` while the additive migration remains in place.
