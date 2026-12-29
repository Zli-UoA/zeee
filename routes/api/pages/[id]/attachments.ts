import { defineHandler } from 'void';
import {
  ATTACHMENT_LIMITS,
  ATTACHMENT_READ_TIMEOUT_MS,
  attachmentObjectKey,
  attachmentUrl,
  insertAttachment,
  MAX_ATTACHMENT_BYTES,
  PAGE_ATTACHMENT_QUOTA_BYTES,
  pageAttachmentBytes,
  sanitizeFilename,
  sniffAttachment,
} from '../../../../src/server/attachments';
import { getSessionUser } from '../../../../src/server/auth';
import { sha256HexBytes, uuid } from '../../../../src/server/crypto';
import { getPage, recordAudit } from '../../../../src/server/db';
import { jsonError, pathParam, sameOrigin } from '../../../../src/server/http';
import type { Env } from '../../../../src/server/types';
import { PayloadTooLargeError, readBoundedBytes } from '../../../../src/shared/yjs';

function readFilename(raw: string | undefined): string {
  if (!raw) return 'file';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export const POST = defineHandler(async (c) => {
  const user = await getSessionUser(c);
  if (!user) return jsonError(c, 401, 'login required');
  if (!sameOrigin(c)) return jsonError(c, 403, 'origin mismatch');

  const env = c.env as Env;
  const pageId = pathParam(c, 'id');
  const page = await getPage(env.DB, pageId);
  if (!page) return jsonError(c, 404, 'page not found');

  const declaredLength = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ATTACHMENT_BYTES) {
    return jsonError(c, 413, 'attachment is too large');
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBytes(
      c.req.raw.body,
      MAX_ATTACHMENT_BYTES,
      AbortSignal.timeout(ATTACHMENT_READ_TIMEOUT_MS),
    );
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonError(c, 413, 'attachment is too large');
    }
    return jsonError(c, 400, 'invalid attachment body');
  }
  if (bytes.byteLength === 0) return jsonError(c, 400, 'empty attachment');

  const sniffed = sniffAttachment(bytes);
  if (bytes.byteLength > ATTACHMENT_LIMITS[sniffed.kind]) {
    return jsonError(c, 413, `${sniffed.kind} attachment is too large`);
  }

  const used = await pageAttachmentBytes(env.DB, pageId);
  if (used + bytes.byteLength > PAGE_ATTACHMENT_QUOTA_BYTES) {
    return jsonError(c, 413, 'page attachment quota exceeded');
  }

  const id = uuid();
  const objectKey = attachmentObjectKey(pageId, id);
  const filename = sanitizeFilename(readFilename(c.req.header('x-zeee-filename')));
  const sha256 = await sha256HexBytes(bytes);

  await env.ATTACHMENTS.put(objectKey, bytes, {
    httpMetadata: { contentType: sniffed.contentType },
  });
  try {
    const inserted = await insertAttachment(env.DB, {
      id,
      pageId,
      objectKey,
      filename,
      kind: sniffed.kind,
      contentType: sniffed.contentType,
      byteSize: bytes.byteLength,
      sha256,
      createdBy: user.id,
      createdAt: Date.now(),
    });
    if (!inserted) {
      // The page was trashed or the quota was exceeded while this upload was
      // in flight. Remove the object we already wrote and report the reason.
      await env.ATTACHMENTS.delete(objectKey).catch(() => undefined);
      const current = await getPage(env.DB, pageId);
      return current
        ? jsonError(c, 413, 'page attachment quota exceeded')
        : jsonError(c, 404, 'page not found');
    }
  } catch (error) {
    // Keep R2 and D1 consistent; a failed delete is collected by the GC.
    await env.ATTACHMENTS.delete(objectKey).catch(() => undefined);
    throw error;
  }
  await recordAudit(env.DB, user.id, 'attachment.upload', 'attachment', id);

  return c.json(
    {
      attachment: {
        id,
        url: attachmentUrl(id),
        kind: sniffed.kind,
        contentType: sniffed.contentType,
        byteSize: bytes.byteLength,
        filename,
      },
    },
    201,
  );
});
