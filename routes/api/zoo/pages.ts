import { defineHandler } from 'void';
import { listPages, searchPages } from '../../../src/server/db';
import { jsonError } from '../../../src/server/http';
import { PaginationError } from '../../../src/server/pagination';
import { authorizeZoo } from '../../../src/server/zoo';

export const POST = defineHandler(async (c) => {
  const grant = await authorizeZoo(c);
  if (grant instanceof Response) return grant;
  const { db, input } = grant;
  if ((input.cursor != null && typeof input.cursor !== 'string') || typeof input.query !== 'string')
    return jsonError(c, 400, 'invalid parameters');
  const options = { cursor: input.cursor, limit: 25 };
  try {
    const result = input.query
      ? await searchPages(db, input.query, options)
      : await listPages(db, options);
    const authors = new Map<string, string>();
    if (input.query && result.items.length) {
      const rows = await db
        .prepare(
          `SELECT p.id, u.display_name FROM page p LEFT JOIN app_user u ON u.id=p.created_by WHERE p.id IN (${result.items.map(() => '?').join(',')}) AND p.deleted_at IS NULL`,
        )
        .bind(...result.items.map((p) => p.id))
        .all<{ id: string; display_name: string | null }>();
      for (const row of rows.results) authors.set(row.id, row.display_name ?? '');
    }
    return c.json({
      pages: result.items
        .filter((p) => !input.query || authors.has(p.id))
        .map((p) => ({
          id: p.id,
          title: p.title,
          author: 'createdByName' in p ? p.createdByName : (authors.get(p.id) ?? ''),
        })),
      cursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof PaginationError) return jsonError(c, 400, error.message);
    throw error;
  }
});
