import { defineHandler } from 'void';
import { jsonError } from '../../../src/server/http';
import { authorizeZoo } from '../../../src/server/zoo';

export const POST = defineHandler(async (c) => {
  const grant = await authorizeZoo(c);
  if (grant instanceof Response) return grant;
  const { db, input } = grant;
  if (
    typeof input.page_id !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.page_id)
  )
    return jsonError(c, 400, 'invalid page id');
  const page = await db
    .prepare(
      `SELECT p.id, p.title, b.markdown FROM page p JOIN page_body b ON b.page_id = p.id
     WHERE p.id = ? AND p.deleted_at IS NULL`,
    )
    .bind(input.page_id)
    .first();
  if (!page) return jsonError(c, 404, 'page not found');
  return c.json(page);
});
