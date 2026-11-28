import type { Response } from 'express';
import type { HttpRequest } from './request-context.js';
import type { SyncMutation } from '../modules/sync/contracts.js';
export function syncMutation(
  request: HttpRequest,
  kind: SyncMutation['kind'],
  documentId: string | null,
  permission: SyncMutation['action']['permission'],
  status = 200,
): SyncMutation {
  return {
    action: { permission },
    mutationId: request.headers['x-sync-id'],
    version: request.headers['x-sync-version'],
    baseVersion: request.headers['x-sync-base-version'],
    kind,
    documentId,
    status,
    method: request.method,
    path: request.originalUrl,
    body: request.body,
  };
}
export function sendMutation(
  response: Response,
  result: { status: number; body: unknown },
) {
  response.status(result.status);
  return result.body;
}
