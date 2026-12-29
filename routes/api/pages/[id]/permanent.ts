import { defineHandler } from 'void';
import { listDeletedPageAttachmentKeys } from '../../../../src/server/attachments';
import { getSessionUser } from '../../../../src/server/auth';
import { beginPagePurge, permanentlyDeletePage, recordAudit } from '../../../../src/server/db';
import { jsonError, pathParam, sameOrigin } from '../../../../src/server/http';
import type { Env } from '../../../../src/server/types';

export const DELETE = defineHandler(async (c) => {
  const user = await getSessionUser(c);
  if (!user) return jsonError(c, 401, 'login required');
  if (!sameOrigin(c)) return jsonError(c, 403, 'origin mismatch');

  const env = c.env as Env;
  const pageId = pathParam(c, 'id');

  // Mark the page as purging before removing any bytes. Until the purge
  // completes, restore is refused: a partially deleted page must not come back
  // with missing attachments. A failed cleanup leaves the marker in place so
  // repeating this request resumes from the remaining objects.
  if (!(await beginPagePurge(env.DB, pageId))) {
    return jsonError(c, 404, 'deleted page not found');
  }

  const keys = await listDeletedPageAttachmentKeys(env.DB, pageId);
  for (const key of keys) {
    try {
      await env.ATTACHMENTS.delete(key);
    } catch {
      return jsonError(c, 503, 'attachment cleanup failed; retry');
    }
  }

  const deleted = await permanentlyDeletePage(env.DB, pageId);
  if (!deleted) return jsonError(c, 404, 'deleted page not found');
  await recordAudit(env.DB, user.id, 'page.permanent_delete', 'page', pageId);
  return { ok: true };
});
