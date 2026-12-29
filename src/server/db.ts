import { randomToken, sha256Base64Url, uuid } from './crypto';
import { ensureSchema } from './schema';
import {
  DEFAULT_SEARCH_SIZE,
  PaginationError,
  pageSize,
  pageSlice,
  readCursor,
  type Cursor,
} from './pagination';
import {
  type DeletedPageSummary,
  type LinkTarget,
  type PageRecord,
  type PageNavigation,
  type PageSlice,
  type PaginationOptions,
  type PageSort,
  type PageSummary,
  type RevisionRecord,
  type SearchResult,
  type SessionUser,
} from './types';

const EXCERPT_LENGTH = 180;
const EXCERPT_SOURCE_LENGTH = 1000;
// Hosted D1 rejects LIKE patterns longer than 50 bytes. Keep a few bytes of
// headroom and count the two surrounding wildcards in the budget.
export const D1_LIKE_PATTERN_MAX_BYTES = 50;
export const LIKE_PATTERN_MAX_BYTES = 44;

function clampByteBudget(maxBytes: number): number {
  if (!Number.isFinite(maxBytes)) return LIKE_PATTERN_MAX_BYTES;
  return Math.max(0, Math.min(D1_LIKE_PATTERN_MAX_BYTES, Math.floor(maxBytes)));
}

/**
 * Return the longest leading substring whose per-character UTF-8 encoding,
 * after applying `escapeChar`, fits in `maxBytes`. Whole characters are
 * added at a time, so multibyte text ends on a valid boundary and escape
 * sequences are never split.
 */
export function clampLikeText(
  text: string,
  maxBytes: number,
  escapeChar: (char: string) => string = (char) => char,
): string {
  const limit = clampByteBudget(maxBytes);
  const encoder = new TextEncoder();
  let prefix = '';
  let used = 0;
  for (const char of text) {
    const escaped = escapeChar(char);
    const size = encoder.encode(escaped).byteLength;
    if (used + size > limit) break;
    prefix += escaped;
    used += size;
  }
  return prefix;
}

/**
 * Build a `%query%` LIKE pattern whose UTF-8 encoding never exceeds the D1
 * byte limit, even when a larger `maxBytes` is requested. Truncation happens
 * on character boundaries and keeps the leading substring, so a prefix of the
 * query still matches as a substring. Budgets below two bytes cannot hold
 * both wildcards and return the shortest pattern that fits instead.
 */
export function clampLikePattern(query: string, maxBytes = LIKE_PATTERN_MAX_BYTES): string {
  const limit = clampByteBudget(maxBytes);
  if (limit < 2) return '%'.slice(0, limit);
  return `%${clampLikeText(query, limit - 2)}%`;
}

export class PathConflictError extends Error {
  constructor() {
    super('PATH_CONFLICT');
    this.name = 'PathConflictError';
  }
}

function isPathConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('PATH_CONFLICT') ||
    (message.includes('UNIQUE constraint failed') && message.includes('page.title'))
  );
}

function rethrowPathConflict(error: unknown): never {
  if (isPathConflict(error)) throw new PathConflictError();
  throw error;
}

const UPSERT_PAGE_ALIAS = `INSERT INTO page_alias (alias, page_id, created_at) VALUES (?, ?, ?)
  ON CONFLICT(alias) DO UPDATE SET page_id = excluded.page_id, created_at = excluded.created_at`;

type UserRow = {
  id: string;
  issuer: string;
  subject: string;
  username: string;
  display_name: string;
};

type PageRow = {
  id: string;
  title: string;
  created_by: string;
  created_at: number;
  updated_at: number;
};

type PageSummaryRow = {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  created_by_name: string | null;
  updated_by: string | null;
  updated_by_name: string | null;
  excerpt_source: string | null;
};

type DeletedPageRow = PageSummaryRow & {
  deleted_at: number;
};

type SearchRow = {
  updated_by: string | null;
  updated_by_name: string | null;
  rank: number;
  id: string;
  title: string;
  excerpt: string | null;
  updated_at: number;
};

type LinkTargetRow = {
  id: string;
  title: string;
  updated_at: number;
  alias: string | null;
};

type RevisionRow = {
  id: string;
  page_id: string;
  version: number;
  markdown: string;
  author_id: string | null;
  author_name?: string | null;
  manual: number;
  created_at: number;
};

export type UpsertUserInput = {
  issuer: string;
  subject: string;
  username: string;
  displayName: string;
};

export async function upsertUser(db: D1Database, input: UpsertUserInput): Promise<SessionUser> {
  await ensureSchema(db);
  const existing = await db
    .prepare(
      'SELECT id, issuer, subject, username, display_name FROM app_user WHERE issuer = ? AND subject = ?',
    )
    .bind(input.issuer, input.subject)
    .first<UserRow>();

  const timestamp = Date.now();
  if (existing) {
    await db
      .prepare('UPDATE app_user SET username = ?, display_name = ?, updated_at = ? WHERE id = ?')
      .bind(input.username, input.displayName, timestamp, existing.id)
      .run();
    return {
      id: existing.id,
      username: input.username,
      displayName: input.displayName,
    };
  }

  const id = uuid();
  await db
    .prepare(
      'INSERT INTO app_user (id, issuer, subject, username, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, input.issuer, input.subject, input.username, input.displayName, timestamp, timestamp)
    .run();
  return { id, username: input.username, displayName: input.displayName };
}

export async function createSession(db: D1Database, userId: string): Promise<string> {
  await ensureSchema(db);
  const token = randomToken();
  const id = await sha256Base64Url(token);
  const timestamp = Date.now();
  const expiresAt = timestamp + 1000 * 60 * 60 * 24 * 7;
  await db
    .prepare(
      'INSERT INTO session (id, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(id, userId, timestamp, expiresAt, timestamp)
    .run();
  return token;
}

export async function getUserBySession(db: D1Database, token: string): Promise<SessionUser | null> {
  await ensureSchema(db);
  const id = await sha256Base64Url(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.username, u.display_name, s.expires_at
       FROM session s JOIN app_user u ON u.id = s.user_id
       WHERE s.id = ?`,
    )
    .bind(id)
    .first<{ id: string; username: string; display_name: string; expires_at: number }>();

  if (!row) return null;
  const timestamp = Date.now();
  if (row.expires_at <= timestamp) {
    await db.prepare('DELETE FROM session WHERE id = ?').bind(id).run();
    return null;
  }
  // `last_seen_at` is not read anywhere. Updating it on every authenticated
  // request turns read-only page views into D1 writes (and, on celld, R2
  // LTX writes), so the session lookup stays read-only.
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
  };
}

export async function deleteSession(db: D1Database, token: string): Promise<void> {
  await ensureSchema(db);
  const id = await sha256Base64Url(token);
  await db.prepare('DELETE FROM session WHERE id = ?').bind(id).run();
}

export type LoginFlowInput = {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
};

export async function createLoginFlow(db: D1Database, input: LoginFlowInput): Promise<void> {
  await ensureSchema(db);
  const timestamp = Date.now();
  await db
    .prepare(
      'INSERT INTO login_flow (state, nonce, code_verifier, return_to, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(
      input.state,
      input.nonce,
      input.codeVerifier,
      input.returnTo,
      timestamp,
      timestamp + 10 * 60 * 1000,
    )
    .run();
}

export async function consumeLoginFlow(
  db: D1Database,
  state: string,
): Promise<{ nonce: string; codeVerifier: string; returnTo: string } | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT nonce, code_verifier, return_to, expires_at FROM login_flow WHERE state = ?')
    .bind(state)
    .first<{ nonce: string; code_verifier: string; return_to: string; expires_at: number }>();
  await db.prepare('DELETE FROM login_flow WHERE state = ?').bind(state).run();
  if (!row || row.expires_at <= Date.now()) return null;
  return { nonce: row.nonce, codeVerifier: row.code_verifier, returnTo: row.return_to };
}

const SUMMARY_COLUMNS = `p.id, p.title, p.created_at, p.updated_at,
  u.display_name AS created_by_name, e.author_id AS updated_by, editor.display_name AS updated_by_name,
  substr(COALESCE(b.markdown, ''), 1, ${EXCERPT_SOURCE_LENGTH}) AS excerpt_source`;
const EDITOR_JOINS = `LEFT JOIN page_last_editor e ON e.page_id = p.id
  LEFT JOIN app_user editor ON editor.id = e.author_id`;
const SUMMARY_JOINS = `LEFT JOIN app_user u ON u.id = p.created_by
  LEFT JOIN page_body b ON b.page_id = p.id ${EDITOR_JOINS}`;

// The sidebar and recent-page reconciliation need the complete lightweight catalogue,
// independently of the currently displayed page, sort, and search query.
export async function listPageNavigation(db: D1Database): Promise<PageNavigation[]> {
  await ensureSchema(db);
  const result = await db
    .prepare(`SELECT id, title, updated_at FROM page
    WHERE deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC, id ASC`)
    .all<{ id: string; title: string; updated_at: number }>();
  return result.results.map((row) => ({ id: row.id, title: row.title, updatedAt: row.updated_at }));
}

export async function listPages(
  db: D1Database,
  options: PaginationOptions & { sort?: PageSort } = {},
): Promise<PageSlice<PageSummary>> {
  const limit = pageSize(options);
  const sort = options.sort ?? 'updated';
  const cursor = readCursor(options.cursor, [sort]);
  await ensureSchema(db);
  if (sort === 'title') return listPagesByTitle(db, limit, cursor);
  const primary = sort === 'created' ? 'created_at' : 'updated_at';
  const secondary = sort === 'created' ? 'updated_at' : 'created_at';
  const keys = cursor?.keys ?? [];
  const after = cursor
    ? `AND p.${primary} <= ? AND (p.${primary} < ? OR (p.${primary} = ? AND
    (p.${secondary} < ? OR (p.${secondary} = ? AND p.id > ?))))`
    : '';
  const args = cursor
    ? [keys[0], keys[0], keys[0], keys[1], keys[1], keys[2], limit + 1]
    : [limit + 1];
  const result = await db
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM page p ${SUMMARY_JOINS}
    WHERE p.deleted_at IS NULL ${after}
    ORDER BY p.${primary} DESC, p.${secondary} DESC, p.id ASC LIMIT ?`)
    .bind(...args)
    .all<PageSummaryRow>();
  const slice = pageSlice(result.results, limit, (row) => ({
    v: 1,
    kind: sort,
    query: '',
    keys: [row[primary], row[secondary], row.id],
  }));
  return { ...slice, items: slice.items.map(toPageSummary) };
}

const titleCollator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
type TitleBoundary = { id: string; title: string; updated_at: number };
function compareTitles(a: TitleBoundary, b: TitleBoundary): number {
  return (
    titleCollator.compare(a.title, b.title) ||
    b.updated_at - a.updated_at ||
    a.id.localeCompare(b.id)
  );
}

async function listPagesByTitle(
  db: D1Database,
  limit: number,
  cursor: Cursor | null,
): Promise<PageSlice<PageSummary>> {
  // SQLite/D1 cannot register an ICU collation. Preserve the existing Japanese
  // natural order over thin metadata; only hydrate the requested page's bodies.
  const result = await db
    .prepare(`SELECT id, title, updated_at FROM page
    WHERE deleted_at IS NULL`)
    .all<TitleBoundary>();
  const boundary = cursor
    ? {
        title: cursor.keys[0] as string,
        updated_at: cursor.keys[1] as number,
        id: cursor.keys[2] as string,
      }
    : null;
  const candidates = result.results
    .filter((row) => !boundary || compareTitles(row, boundary) > 0)
    .sort(compareTitles);
  const slice = pageSlice(candidates, limit, (row) => ({
    v: 1,
    kind: 'title',
    query: '',
    keys: [row.title, row.updated_at, row.id],
  }));
  if (!slice.items.length) return { ...slice, items: [] };
  const rows = await db
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM page p ${SUMMARY_JOINS}
    WHERE p.deleted_at IS NULL AND p.id IN (${slice.items.map(() => '?').join(',')})`)
    .bind(...slice.items.map((row) => row.id))
    .all<PageSummaryRow>();
  const byId = new Map(rows.results.map((row) => [row.id, toPageSummary(row)]));
  return {
    ...slice,
    items: slice.items.flatMap((row) => {
      const page = byId.get(row.id);
      return page ? [page] : [];
    }),
  };
}

export async function listLinkTargets(db: D1Database): Promise<LinkTarget[]> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `WITH targets AS (
         SELECT id, title, updated_at FROM page
         WHERE deleted_at IS NULL
         ORDER BY updated_at DESC
       )
       SELECT t.id, t.title, t.updated_at, a.alias
       FROM targets t
       LEFT JOIN page_alias a
         ON a.page_id = t.id
        AND a.alias NOT IN (SELECT title FROM page WHERE deleted_at IS NULL)
       ORDER BY t.updated_at DESC, t.id ASC, a.created_at DESC, a.alias ASC`,
    )
    .all<LinkTargetRow>();

  const targets = new Map<string, LinkTarget>();
  for (const row of result.results ?? []) {
    let target = targets.get(row.id);
    if (!target) {
      target = { id: row.id, title: row.title, updatedAt: row.updated_at, aliases: [] };
      targets.set(row.id, target);
    }
    if (row.alias) target.aliases.push(row.alias);
  }
  return [...targets.values()];
}

export async function listDeletedPages(
  db: D1Database,
  options: PaginationOptions = {},
): Promise<PageSlice<DeletedPageSummary>> {
  const limit = pageSize(options);
  const cursor = readCursor(options.cursor, ['trash']);
  await ensureSchema(db);
  const totalRow = await db
    .prepare('SELECT COUNT(*) AS count FROM page WHERE deleted_at IS NOT NULL')
    .first<{ count: number }>();
  const total = Number(totalRow?.count ?? 0);
  const after = cursor
    ? 'AND p.deleted_at <= ? AND (p.deleted_at < ? OR (p.deleted_at = ? AND p.id > ?))'
    : '';
  const args = cursor
    ? [cursor.keys[0], cursor.keys[0], cursor.keys[0], cursor.keys[1], limit + 1]
    : [limit + 1];
  const result = await db
    .prepare(`SELECT ${SUMMARY_COLUMNS}, p.deleted_at FROM page p ${SUMMARY_JOINS}
    WHERE p.deleted_at IS NOT NULL ${after} ORDER BY p.deleted_at DESC, p.id ASC LIMIT ?`)
    .bind(...args)
    .all<DeletedPageRow>();
  const slice = pageSlice(result.results, limit, (row) => ({
    v: 1,
    kind: 'trash',
    query: '',
    keys: [row.deleted_at, row.id],
  }));
  return { ...slice, items: slice.items.map(toDeletedPageSummary), total };
}

export function sortPageSummaries(pages: PageSummary[], sort: PageSort): PageSummary[] {
  const sorted = [...pages];
  if (sort === 'title') {
    sorted.sort(
      (a, b) =>
        a.title.localeCompare(b.title, 'ja', { numeric: true, sensitivity: 'base' }) ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
  } else if (sort === 'created') {
    sorted.sort(
      (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
  } else {
    sorted.sort(
      (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
  }
  return sorted;
}

export function excerptFromMarkdown(markdown: string, maxLength = EXCERPT_LENGTH): string {
  const plain = markdown
    .replace(/\r\n?/g, '\n')
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/~~~[^\n]*\n?([\s\S]*?)~~~/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/~~/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const characters = Array.from(plain);
  if (characters.length <= maxLength) return plain;
  return `${characters.slice(0, maxLength).join('').trimEnd()}…`;
}

function toPageSummary(row: PageSummaryRow): PageSummary {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    createdByName: row.created_by_name ?? '',
    updatedBy: row.updated_by ?? null,
    updatedByName: row.updated_by_name ?? '',
    excerpt: excerptFromMarkdown(row.excerpt_source ?? ''),
    updatedAt: row.updated_at,
  };
}

function toDeletedPageSummary(row: DeletedPageRow): DeletedPageSummary {
  return {
    ...toPageSummary(row),
    deletedAt: row.deleted_at,
  };
}

export async function getPage(db: D1Database, pageId: string): Promise<PageRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT p.id, p.title, p.created_by, p.created_at, p.updated_at,
              u.display_name AS created_by_name, e.author_id AS updated_by, editor.display_name AS updated_by_name,
              COALESCE(b.markdown, '') AS markdown
       FROM page p
       LEFT JOIN app_user u ON u.id = p.created_by
       LEFT JOIN page_body b ON b.page_id = p.id
       ${EDITOR_JOINS}
       WHERE p.id = ? AND p.deleted_at IS NULL`,
    )
    .bind(pageId)
    .first<PageRow & PageSummaryRow & { markdown: string }>();
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    createdBy: row.created_by,
    createdByName: row.created_by_name ?? '',
    updatedBy: row.updated_by ?? null,
    updatedByName: row.updated_by_name ?? '',
    createdAt: row.created_at,
    excerpt: excerptFromMarkdown(row.markdown),
    updatedAt: row.updated_at,
    markdown: row.markdown,
  };
}

export async function getDeletedPageTitle(db: D1Database, pageId: string): Promise<string | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT title FROM page WHERE id = ? AND deleted_at IS NOT NULL')
    .bind(pageId)
    .first<{ title: string }>();
  return row?.title ?? null;
}

export async function createPage(
  db: D1Database,
  title: string,
  userId: string,
): Promise<PageSummary> {
  await ensureSchema(db);
  const id = uuid();
  const timestamp = Date.now();
  const author = await db
    .prepare('SELECT display_name FROM app_user WHERE id = ?')
    .bind(userId)
    .first<{ display_name: string }>();
  await db
    .batch([
      db
        .prepare(
          'INSERT INTO page (id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(id, title, userId, timestamp, timestamp),
      db
        .prepare('INSERT INTO page_body (page_id, markdown, updated_at) VALUES (?, ?, ?)')
        .bind(id, '', timestamp),
      editorStatement(db, id, userId, timestamp),
      db.prepare('DELETE FROM page_fts WHERE page_id = ?').bind(id),
      db
        .prepare('INSERT INTO page_fts (page_id, title, body) VALUES (?, ?, ?)')
        .bind(id, title, ''),
    ])
    .catch(rethrowPathConflict);
  return {
    id,
    title,
    createdAt: timestamp,
    createdByName: author?.display_name ?? '',
    updatedBy: userId,
    updatedByName: author?.display_name ?? '',
    excerpt: '',
    updatedAt: timestamp,
  };
}

export async function addPageAlias(db: D1Database, pageId: string, title: string): Promise<void> {
  await ensureSchema(db);
  const alias = title.trim();
  if (!alias) return;
  await db.prepare(UPSERT_PAGE_ALIAS).bind(alias, pageId, Date.now()).run();
}

export async function updatePageTitle(
  db: D1Database,
  pageId: string,
  title: string,
  previousTitle?: string,
  actorId?: string,
): Promise<void> {
  await ensureSchema(db);
  const timestamp = Date.now();
  const previous = previousTitle?.trim() ?? '';
  const statements: D1PreparedStatement[] = [];
  if (previous && previous !== title) {
    statements.push(db.prepare(UPSERT_PAGE_ALIAS).bind(previous, pageId, timestamp));
  }
  statements.push(
    db
      .prepare('UPDATE page SET title = ?, updated_at = ? WHERE id = ?')
      .bind(title, timestamp, pageId),
    db.prepare('DELETE FROM page_fts WHERE page_id = ?').bind(pageId),
    db
      .prepare(
        `INSERT INTO page_fts (page_id, title, body)
         SELECT p.id, p.title, COALESCE(b.markdown, '') FROM page p
         LEFT JOIN page_body b ON b.page_id = p.id WHERE p.id = ?`,
      )
      .bind(pageId),
  );
  if (actorId) statements.push(editorStatement(db, pageId, actorId, timestamp));
  await db.batch(statements).catch(rethrowPathConflict);
}

export async function softDeletePage(db: D1Database, pageId: string): Promise<void> {
  await ensureSchema(db);
  const timestamp = Date.now();
  await db.batch([
    db
      .prepare('UPDATE page SET deleted_at = ?, updated_at = ? WHERE id = ?')
      .bind(timestamp, timestamp, pageId),
    db.prepare('DELETE FROM page_fts WHERE page_id = ?').bind(pageId),
  ]);
}

export async function undeletePage(db: D1Database, pageId: string): Promise<boolean> {
  await ensureSchema(db);
  const timestamp = Date.now();
  const results = await db
    .batch([
      db
        .prepare(
          `UPDATE page SET deleted_at = NULL, updated_at = ?
           WHERE id = ? AND deleted_at IS NOT NULL AND purge_started_at IS NULL`,
        )
        .bind(timestamp, pageId),
      db
        .prepare(
          `DELETE FROM page_fts WHERE page_id = ?
         AND EXISTS (SELECT 1 FROM page WHERE id = ? AND deleted_at IS NULL AND updated_at = ?)`,
        )
        .bind(pageId, pageId, timestamp),
      db
        .prepare(
          `INSERT INTO page_fts (page_id, title, body)
         SELECT p.id, p.title, COALESCE(b.markdown, '') FROM page p
         LEFT JOIN page_body b ON b.page_id = p.id
         WHERE p.id = ? AND p.deleted_at IS NULL AND p.updated_at = ?`,
        )
        .bind(pageId, timestamp),
    ])
    .catch(rethrowPathConflict);
  return (results[0]?.meta.changes ?? 0) > 0;
}

/**
 * Mark a trashed page as purging before its R2 objects are removed. While the
 * marker is set, undeletePage refuses to restore it, so a page whose files
 * were partially deleted can never come back. Idempotent for retries.
 */
export async function beginPagePurge(db: D1Database, pageId: string): Promise<boolean> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `UPDATE page SET purge_started_at = ?
       WHERE id = ? AND deleted_at IS NOT NULL AND purge_started_at IS NULL`,
    )
    .bind(Date.now(), pageId)
    .run();
  if ((result.meta.changes ?? 0) > 0) return true;
  // A retry after a partial cleanup finds the marker already set. Check the
  // deleted row explicitly rather than relying on UPDATE changes semantics
  // for a no-op assignment, and reject missing or active pages.
  const row = await db
    .prepare('SELECT 1 AS present FROM page WHERE id = ? AND deleted_at IS NOT NULL')
    .bind(pageId)
    .first<{ present: number }>();
  return row !== null;
}

export async function isPagePurgeInProgress(db: D1Database, pageId: string): Promise<boolean> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT purge_started_at FROM page WHERE id = ? AND deleted_at IS NOT NULL')
    .bind(pageId)
    .first<{ purge_started_at: number | null }>();
  return typeof row?.purge_started_at === 'number';
}

export async function permanentlyDeletePage(db: D1Database, pageId: string): Promise<boolean> {
  await ensureSchema(db);
  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM revision WHERE page_id = ?
         AND EXISTS (SELECT 1 FROM page WHERE id = ? AND deleted_at IS NOT NULL)`,
      )
      .bind(pageId, pageId),
    db
      .prepare(
        `DELETE FROM page_fts WHERE page_id = ?
         AND EXISTS (SELECT 1 FROM page WHERE id = ? AND deleted_at IS NOT NULL)`,
      )
      .bind(pageId, pageId),
    db
      .prepare(
        `DELETE FROM page_body WHERE page_id = ?
         AND EXISTS (SELECT 1 FROM page WHERE id = ? AND deleted_at IS NOT NULL)`,
      )
      .bind(pageId, pageId),
    db.prepare('DELETE FROM page WHERE id = ? AND deleted_at IS NOT NULL').bind(pageId),
  ]);
  return (results[results.length - 1]?.meta.changes ?? 0) > 0;
}

export async function materializePage(
  db: D1Database,
  pageId: string,
  markdown: string,
  actorId: string | null = null,
  updateSearch = true,
): Promise<string> {
  await ensureSchema(db);
  const timestamp = Date.now();
  const page = await db
    .prepare('SELECT title FROM page WHERE id = ?')
    .bind(pageId)
    .first<{ title: string }>();
  const title = page?.title ?? 'Untitled';
  const statements: D1PreparedStatement[] = [
    editorStatement(db, pageId, actorId, timestamp, markdown),
    // Reindexing unchanged text must not move a page to the top of the recent list.
    db
      .prepare(
        `UPDATE page SET updated_at = ? WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM page_body WHERE page_id = ? AND markdown = ?)`,
      )
      .bind(timestamp, pageId, pageId, markdown),
    db
      .prepare(
        `INSERT INTO page_body (page_id, markdown, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(page_id) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at`,
      )
      .bind(pageId, markdown, timestamp),
  ];
  if (updateSearch) {
    // Trigrams make a full reindex of a page expensive. The DO calls this
    // with updateSearch=false for routine body saves and rebuilds the search
    // entry on a slower cadence.
    statements.push(
      db.prepare('DELETE FROM page_fts WHERE page_id = ?').bind(pageId),
      db
        .prepare('INSERT INTO page_fts (page_id, title, body) VALUES (?, ?, ?)')
        .bind(pageId, title, markdown),
    );
  }
  await db.batch(statements);
  return title;
}

export async function createRevision(
  db: D1Database,
  pageId: string,
  markdown: string,
  authorId: string | null,
  manual: boolean,
): Promise<number> {
  await ensureSchema(db);
  const current = await db
    .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM revision WHERE page_id = ?')
    .bind(pageId)
    .first<{ version: number }>();
  const version = current?.version ?? 1;
  await db.batch([
    db
      .prepare(
        'INSERT INTO revision (id, page_id, version, markdown, author_id, manual, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(uuid(), pageId, version, markdown, authorId, manual ? 1 : 0, Date.now()),
    db.prepare('UPDATE page SET updated_at = ? WHERE id = ?').bind(Date.now(), pageId),
  ]);
  return version;
}

export async function latestRevision(
  db: D1Database,
  pageId: string,
): Promise<RevisionRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM revision WHERE page_id = ? ORDER BY version DESC LIMIT 1')
    .bind(pageId)
    .first<RevisionRow>();
  return row ? toRevision(row) : null;
}

export async function getRevision(
  db: D1Database,
  pageId: string,
  version: number,
): Promise<RevisionRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM revision WHERE page_id = ? AND version = ?')
    .bind(pageId, version)
    .first<RevisionRow>();
  return row ? toRevision(row) : null;
}

export async function listRevisions(db: D1Database, pageId: string): Promise<RevisionRecord[]> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `SELECT r.*, u.display_name AS author_name
       FROM revision r
       LEFT JOIN app_user u ON u.id = r.author_id
       WHERE r.page_id = ? ORDER BY r.version DESC LIMIT 50`,
    )
    .bind(pageId)
    .all<RevisionRow>();
  return (result.results ?? []).map(toRevision);
}

function toRevision(row: RevisionRow): RevisionRecord {
  return {
    id: row.id,
    pageId: row.page_id,
    version: row.version,
    markdown: row.markdown,
    authorId: row.author_id,
    authorName: row.author_name ?? null,
    manual: row.manual,
    createdAt: row.created_at,
  };
}

export async function searchPages(
  db: D1Database,
  query: string,
  options: PaginationOptions = {},
): Promise<PageSlice<SearchResult>> {
  const limit = pageSize(options, DEFAULT_SEARCH_SIZE);
  const trimmed = query.trim();
  if (trimmed.length > 500) throw new PaginationError('q must be at most 500 characters');
  const cursor = readCursor(options.cursor, ['fts', 'like'], trimmed);
  if (!trimmed) return { items: [], nextCursor: null, limit, total: 0 };
  await ensureSchema(db);
  if (cursor?.kind === 'fts' || (!cursor && Array.from(trimmed).length >= 3)) {
    try {
      const match = `"${trimmed.replaceAll('"', '""')}"`;
      const after = cursor ? 'AND (rank > ? OR (rank = ? AND p.id > ?))' : '';
      const args = cursor
        ? [match, cursor.keys[0], cursor.keys[0], cursor.keys[1], limit + 1]
        : [match, limit + 1];
      const total = await countSearchPages(db, trimmed, 'fts');
      const result = await db
        .prepare(`SELECT f.page_id AS id, f.title AS title,
        snippet(page_fts, 2, '', '', '…', 16) AS excerpt, rank,
        p.updated_at AS updated_at, e.author_id AS updated_by, editor.display_name AS updated_by_name
        FROM page_fts f JOIN page p ON p.id = f.page_id ${EDITOR_JOINS}
        WHERE page_fts MATCH ? AND p.deleted_at IS NULL ${after}
        ORDER BY rank ASC, p.id ASC LIMIT ?`)
        .bind(...args)
        .all<SearchRow>();
      const slice = pageSlice(result.results, limit, (row) => ({
        v: 1,
        kind: 'fts',
        query: trimmed,
        keys: [row.rank, row.id],
      }));
      return {
        ...slice,
        items: slice.items.map(toSearchResult),
        total,
      };
    } catch (error) {
      // Never change ranking midway through a cursor traversal.
      if (cursor) throw error;
      // Preserve the existing LIKE fallback for stores without usable FTS.
    }
  }
  const like = clampLikePattern(trimmed);
  const after = cursor
    ? 'AND p.updated_at <= ? AND (p.updated_at < ? OR (p.updated_at = ? AND p.id > ?))'
    : '';
  const args = cursor
    ? [like, like, cursor.keys[0], cursor.keys[0], cursor.keys[0], cursor.keys[1], limit + 1]
    : [like, like, limit + 1];
  const total = await countSearchPages(db, trimmed, 'like');
  const result = await db
    .prepare(`SELECT p.id, p.title,
    substr(COALESCE(b.markdown, ''), 1, ${EXCERPT_SOURCE_LENGTH}) AS excerpt,
    p.updated_at AS updated_at, e.author_id AS updated_by, editor.display_name AS updated_by_name
    FROM page p LEFT JOIN page_body b ON b.page_id = p.id ${EDITOR_JOINS}
    WHERE p.deleted_at IS NULL AND (p.title LIKE ? OR b.markdown LIKE ?) ${after}
    ORDER BY p.updated_at DESC, p.id ASC LIMIT ?`)
    .bind(...args)
    .all<SearchRow>();
  const slice = pageSlice(result.results, limit, (row) => ({
    v: 1,
    kind: 'like',
    query: trimmed,
    keys: [row.updated_at, row.id],
  }));
  return {
    ...slice,
    items: slice.items.map(toSearchResult),
    total,
  };
}

async function countSearchPages(
  db: D1Database,
  query: string,
  kind: 'fts' | 'like',
): Promise<number> {
  if (kind === 'fts') {
    const match = `"${query.replaceAll('"', '""')}"`;
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM page_fts f JOIN page p ON p.id = f.page_id
         WHERE page_fts MATCH ? AND p.deleted_at IS NULL`,
      )
      .bind(match)
      .first<{ count: number }>();
    return Number(row?.count ?? 0);
  }

  const like = clampLikePattern(query);
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM page p LEFT JOIN page_body b ON b.page_id = p.id
       WHERE p.deleted_at IS NULL AND (p.title LIKE ? OR b.markdown LIKE ?)`,
    )
    .bind(like, like)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

function toSearchResult(row: SearchRow): SearchResult {
  return {
    id: row.id,
    title: row.title,
    excerpt: excerptFromMarkdown(row.excerpt ?? ''),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by ?? null,
    updatedByName: row.updated_by_name ?? '',
  };
}

function editorStatement(
  db: D1Database,
  pageId: string,
  actorId: string | null,
  timestamp: number,
  changedMarkdown?: string,
): D1PreparedStatement {
  // A snapshot or alarm with unchanged content must not replace a later rename's editor.
  const condition =
    changedMarkdown === undefined
      ? ''
      : 'WHERE NOT EXISTS (SELECT 1 FROM page_body WHERE page_id = ? AND markdown = ?)';
  const args =
    changedMarkdown === undefined
      ? [pageId, actorId, timestamp]
      : [pageId, actorId, timestamp, pageId, changedMarkdown];
  return db
    .prepare(`INSERT INTO page_last_editor (page_id, author_id, edited_at) SELECT ?, ?, ? ${condition}
    ON CONFLICT(page_id) DO UPDATE SET author_id = excluded.author_id, edited_at = excluded.edited_at`)
    .bind(...args);
}

export async function recordAudit(
  db: D1Database,
  actorId: string | null,
  action: string,
  targetType: string,
  targetId: string | null,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      'INSERT INTO audit_event (id, actor_id, action, target_type, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(uuid(), actorId, action, targetType, targetId, Date.now())
    .run();
}
