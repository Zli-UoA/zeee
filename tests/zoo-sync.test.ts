import { createHash } from 'node:crypto';
import type { CloudContext } from 'void';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { POST as list } from '../routes/api/zoo/pages';
import { POST } from '../routes/api/zoo/page';
import { createPage, materializePage, softDeletePage, upsertUser } from '../src/server/db';
import { readCursor } from '../src/server/pagination';
import { sqliteD1 } from './helpers/d1';

const issuer = 'https://accounts.example.test';
const token = 'a'.repeat(43);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = digest(token);
const stores: ReturnType<typeof sqliteD1>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.sqlite.close();
});

async function fixture(hashes = hash) {
  const store = sqliteD1();
  stores.push(store);
  const { db } = store;
  const user = await upsertUser(db, {
    issuer,
    subject: 'account',
    username: 'alex',
    displayName: 'Alex',
  });
  const page = await createPage(db, 'Docs/Plan', user.id);
  async function read(overrides = {}, bearer = token, handler = POST, scheme = 'Bearer') {
    const setHeader = vi.fn();
    const response = await handler({
      env: { DB: db, ZOO_SYNC_TOKEN_SHA256: hashes },
      header: setHeader,
      req: {
        header: () => scheme + ' ' + bearer,
        json: async () => ({ page_id: page.id, ...overrides }),
      },
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as unknown as CloudContext);
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    return response as Response;
  }
  return { db, page, user, read, sqlite: store.sqlite, queries: store.queries };
}

it('matches the scheme case-insensitively but preserves token case', async () => {
  const { read } = await fixture();
  expect((await read({}, token, POST, 'bearer')).status).toBe(200);
  expect((await read({}, token.toUpperCase(), POST, 'bEaReR')).status).toBe(401);
});

it('returns only the selected active page and reflects subsequent edits', async () => {
  const { db, page, read } = await fixture();
  await materializePage(db, page.id, '# first');
  expect(await (await read()).json()).toEqual({
    id: page.id,
    title: 'Docs/Plan',
    markdown: '# first',
  });
  await materializePage(db, page.id, 'second\n');
  expect(await (await read()).json()).toMatchObject({ markdown: 'second\n' });
  await softDeletePage(db, page.id);
  expect((await read()).status).toBe(404);
});

it('distinguishes malformed page IDs from missing pages', async () => {
  const { read } = await fixture();
  expect((await read({ page_id: '-'.repeat(36) })).status).toBe(400);
  expect((await read({ page_id: 'a'.repeat(36) })).status).toBe(400);
  expect((await read({ page_id: crypto.randomUUID() })).status).toBe(404);
});

it('rejects malformed configuration and credentials, and accepts either rotating token', async () => {
  for (const invalid of ['', hash + ',', hash + ',x', ' ' + hash, [hash, hash, hash].join(',')]) {
    expect((await (await fixture(invalid)).read()).status).toBe(503);
  }
  const next = 'b'.repeat(43);
  const { read, queries } = await fixture(hash.toUpperCase() + ',' + digest(next));
  const start = queries.length;
  for (const value of [token, next]) expect((await read({}, value)).status).toBe(200);
  expect(
    queries
      .slice(start)
      .map((q) => q.sql)
      .join(' '),
  ).not.toMatch(/FROM app_user/i);
  for (const value of ['', ' ' + token, token + ' x', token + 'X'])
    expect((await read({}, value)).status).toBe(401);
  expect((await read({ subject: 'other' })).status).toBe(400);
});

it('lists and searches other authors without exposing bodies', async () => {
  const { db, read } = await fixture();
  const other = await upsertUser(db, {
    issuer,
    subject: 'other',
    username: 'bob',
    displayName: 'Bob',
  });
  const page = await createPage(db, 'Meeting', other.id);
  await materializePage(db, page.id, 'Private content');
  for (const query of ['', 'Meeting', 'Private', 'Pr']) {
    const res = await read({ query }, token, list);
    const data = (await res.json()) as { pages: unknown[] };
    expect(data.pages).toContainEqual({ id: page.id, title: 'Meeting', author: 'Bob' });
  }
  expect(await (await read({ query: '  ' }, token, list)).json()).toEqual({
    pages: [],
    cursor: null,
  });
  expect((await read({ page_id: page.id })).status).toBe(200);
});

it('checks deletion in the same query that returns the author', async () => {
  const { db, sqlite, page, read } = await fixture();
  const prepare = db.prepare.bind(db);
  let deleted = false;
  vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (!deleted && sql.includes('page_fts MATCH')) {
      sqlite.prepare('UPDATE page SET deleted_at = ? WHERE id = ?').run(Date.now(), page.id);
      deleted = true;
    }
    return prepare(sql);
  });
  const result = await read({ query: 'Plan' }, token, list);
  expect(deleted).toBe(true);
  expect(await result.json()).toMatchObject({ pages: [] });
});

it.each([
  { query: '', kind: 'updated', failFts: false },
  { query: 'Plan', kind: 'fts', failFts: false },
  { query: 'Pl', kind: 'like', failFts: false },
  { query: 'Plan', kind: 'like', failFts: true },
])(
  'paginates the Zoo catalogue without counts or excerpts for "$query" via $kind',
  async ({ query, kind, failFts }) => {
    const { db, user, read, queries } = await fixture();
    for (let i = 0; i < 26; i++) await createPage(db, 'Plan ' + i, user.id);
    let attempts = 0;
    if (failFts) {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        if (sql.includes('page_fts MATCH') && ++attempts === 1) throw new Error('FTS unavailable');
        return prepare(sql);
      });
    }
    queries.length = 0;
    const first = (await (await read({ query }, token, list)).json()) as {
      pages: { id: string }[];
      cursor: string;
    };
    expect(first.pages).toHaveLength(25);
    expect(readCursor(first.cursor, ['updated', 'fts', 'like'], query)?.kind).toBe(kind);
    const next = (await (
      await read({ query, cursor: first.cursor }, token, list)
    ).json()) as typeof first;
    if (failFts) expect(attempts).toBe(1);
    expect(next.pages).toHaveLength(2);
    expect(next.cursor).toBeNull();
    expect(new Set([...first.pages, ...next.pages].map((p) => p.id)).size).toBe(27);
    expect(queries.map((q) => q.sql).join(' ')).not.toMatch(/count\s*\(|snippet\s*\(|substr\s*\(/i);
  },
);
