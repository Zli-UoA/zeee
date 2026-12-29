import { defineHandler } from 'void';
import { clampLikePattern } from '../../../src/server/db';
import { jsonError } from '../../../src/server/http';
import { PaginationError, pageSlice, readCursor } from '../../../src/server/pagination';
import { authorizeZoo } from '../../../src/server/zoo';

export const POST = defineHandler(async (c) => {
  const grant = await authorizeZoo(c);
  if (grant instanceof Response) return grant;
  const { db, input } = grant;
  if ((input.cursor != null && typeof input.cursor !== 'string') || typeof input.query !== 'string')
    return jsonError(c, 400, 'invalid parameters');
  try {
    const query = input.query.trim();
    if (input.query && !query) {
      readCursor(input.cursor, ['fts', 'like'], query);
      return c.json({ pages: [], cursor: null });
    }
    const result = await catalogue(db, query, input.cursor);
    return c.json({
      pages: result.items.map(({ id, title, author }) => ({ id, title, author })),
      cursor: result.nextCursor,
    });
  } catch (error) {
    if (error instanceof PaginationError) return jsonError(c, 400, error.message);
    throw error;
  }
});

// Keep the same cursor order as listPages/searchPages, without loading
// excerpts, editor details or a total count for the Zoo picker.
const limit = 25;
const columns = "p.id, p.title, coalesce(u.display_name, '') AS author";
const authorJoin = 'LEFT JOIN app_user u ON u.id = p.created_by';
type Entry = { id: string; title: string; author: string };

async function catalogue(db: D1Database, query: string, token?: string | null) {
  if (query.length > 500) throw new PaginationError('q must be at most 500 characters');
  if (!query) {
    const cursor = readCursor(token, ['updated']);
    const [updated, created, id] = cursor?.keys ?? [];
    const after = cursor
      ? 'AND p.updated_at <= ? AND (p.updated_at < ? OR (p.updated_at = ? AND (p.created_at < ? OR (p.created_at = ? AND p.id > ?))))'
      : '';
    const rows = await db
      .prepare(`SELECT ${columns}, p.updated_at, p.created_at
      FROM page p ${authorJoin} WHERE p.deleted_at IS NULL ${after}
      ORDER BY p.updated_at DESC, p.created_at DESC, p.id ASC LIMIT ?`)
      .bind(...(cursor ? [updated, updated, updated, created, created, id] : []), limit + 1)
      .all<Entry & { updated_at: number; created_at: number }>();
    return pageSlice(rows.results, limit, (row) => ({
      v: 1,
      kind: 'updated',
      query,
      keys: [row.updated_at, row.created_at, row.id],
    }));
  }
  const cursor = readCursor(token, ['fts', 'like'], query);
  const [score, id] = cursor?.keys ?? [];
  if (cursor?.kind === 'fts' || (!cursor && Array.from(query).length >= 3)) {
    try {
      const after = cursor ? 'AND (rank > ? OR (rank = ? AND p.id > ?))' : '';
      const rows = await db
        .prepare(`SELECT ${columns}, rank FROM page_fts f
        JOIN page p ON p.id=f.page_id ${authorJoin}
        WHERE page_fts MATCH ? AND p.deleted_at IS NULL ${after}
        ORDER BY rank ASC, p.id ASC LIMIT ?`)
        .bind(`"${query.replaceAll('"', '""')}"`, ...(cursor ? [score, score, id] : []), limit + 1)
        .all<Entry & { rank: number }>();
      return pageSlice(rows.results, limit, (row) => ({
        v: 1,
        kind: 'fts',
        query,
        keys: [row.rank, row.id],
      }));
    } catch (error) {
      // Only fall back before the first page so the cursor order stays stable.
      if (cursor) throw error;
    }
  }
  const like = clampLikePattern(query);
  const after = cursor
    ? 'AND p.updated_at <= ? AND (p.updated_at < ? OR (p.updated_at = ? AND p.id > ?))'
    : '';
  const rows = await db
    .prepare(`SELECT ${columns}, p.updated_at FROM page p
    LEFT JOIN page_body b ON b.page_id=p.id ${authorJoin}
    WHERE p.deleted_at IS NULL AND (p.title LIKE ? OR b.markdown LIKE ?) ${after}
    ORDER BY p.updated_at DESC, p.id ASC LIMIT ?`)
    .bind(like, like, ...(cursor ? [score, score, score, id] : []), limit + 1)
    .all<Entry & { updated_at: number }>();
  return pageSlice(rows.results, limit, (row) => ({
    v: 1,
    kind: 'like',
    query,
    keys: [row.updated_at, row.id],
  }));
}
