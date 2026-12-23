import { defineHandler } from 'void';
import { attachmentHeaders, getAttachment, parseByteRange } from '../../../src/server/attachments';
import { getSessionUser } from '../../../src/server/auth';
import { jsonError, pathParam } from '../../../src/server/http';
import type { Env } from '../../../src/server/types';

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === '*' || value === etag || value === `W/${etag}`);
}

export const GET = defineHandler(async (c) => {
  const user = await getSessionUser(c);
  if (!user) return jsonError(c, 401, 'login required');

  const env = c.env as Env;
  const attachment = await getAttachment(env.DB, pathParam(c, 'id'));
  if (!attachment) return jsonError(c, 404, 'attachment not found');

  const url = new URL(c.req.url);
  const headers = attachmentHeaders(attachment, {
    download: url.searchParams.get('download') === '1',
    preview: url.searchParams.get('preview') === '1',
  });
  const etag = headers.get('ETag') ?? '';

  if (matchesEtag(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers });
  }

  // If-Range with a stale validator means the whole representation, not a
  // range of a newer object.
  const ifRange = c.req.header('if-range');
  const range = parseByteRange(
    ifRange && !matchesEtag(ifRange, etag) ? undefined : c.req.header('range'),
    attachment.byteSize,
  );
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${attachment.byteSize}`);
    return new Response(null, { status: 416, headers });
  }

  const object = await env.ATTACHMENTS.get(
    attachment.objectKey,
    range ? { range: { offset: range.offset, length: range.length } } : undefined,
  );
  if (!object) return jsonError(c, 404, 'attachment not found');

  if (range) {
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${attachment.byteSize}`);
    headers.set('Content-Length', String(range.length));
  } else {
    headers.set('Content-Length', String(object.size));
  }

  return new Response(object.body, { status: range ? 206 : 200, headers });
});
