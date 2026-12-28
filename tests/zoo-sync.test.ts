import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import type { CloudContext } from 'void';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { POST as list } from '../routes/api/zoo/pages';
import { POST } from '../routes/api/zoo/page';
import { createPage, materializePage, softDeletePage, upsertUser } from '../src/server/db';
import { readCursor } from '../src/server/pagination';
import { sqliteD1 } from './helpers/d1';

const issuer = 'https://accounts.example.test';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const keys = [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }];
const issue = (claims = {}, typ = 'at+jwt', kid = 'test') =>
  new SignJWT({
    iss: issuer,
    aud: 'https://zeee.zli.works/api/zoo',
    sub: 'account',
    client_id: 'sync',
    scope: 'openid profile offline_access',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  })
    .setIssuedAt()
    .setProtectedHeader({ alg: 'RS256', kid, typ })
    .sign(privateKey);
const token = await issue();
const stores: ReturnType<typeof sqliteD1>[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const store of stores.splice(0)) store.sqlite.close();
});

async function fixture(authority = issuer) {
  vi.stubGlobal('fetch', async (url: string) => {
    expect(String(url)).toBe(issuer + '/jwks');
    return Response.json({ keys });
  });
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
  async function read(overrides = {}, bearer = token, enabled = true, handler = POST) {
    const response = await handler({
      env: { DB: db, AUTHZ_ISSUER: authority, ZOO_OAUTH_CLIENT_ID: enabled ? 'sync' : '' },
      header: () => {},
      req: {
        header: () => 'Bearer ' + bearer,
        json: async () => ({ page_id: page.id, ...overrides }),
      },
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as unknown as CloudContext);
    return response as Response;
  }
  return { db, page, user, read, sqlite: store.sqlite, queries: store.queries };
}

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

it('rejects forged credentials, ID tokens, wrong principals and wrong audiences', async () => {
  const { read } = await fixture();
  expect((await read({}, token, false)).status).toBe(503);
  expect((await read({}, token + 'X')).status).toBe(401);
  expect((await read({}, await issue({}, 'JWT'))).status).toBe(401);
  for (const claims of [{ iss: 'other' }, { aud: 'other' }, { exp: 1 }]) {
    expect((await read({}, await issue(claims))).status).toBe(401);
  }
  for (const claims of [{ sub: 'alex' }, { client_id: 'other' }, { scope: 'profile' }]) {
    expect((await read({}, await issue(claims))).status).toBe(403);
  }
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
    const res = await read({ query }, token, true, list);
    const data = (await res.json()) as { pages: unknown[] };
    expect(data.pages).toContainEqual({ id: page.id, title: 'Meeting', author: 'Bob' });
  }
  expect(await (await read({ query: '  ' }, token, true, list)).json()).toEqual({
    pages: [],
    cursor: null,
  });
  expect((await read({ page_id: page.id })).status).toBe(200);
});

it.each([429, 503])('reports a JWKS HTTP %i as a temporary outage', async (status) => {
  const authority = 'https://keys-' + status + '.example.test';
  const { read } = await fixture(authority);
  vi.stubGlobal('fetch', async () => new Response(null, { status }));
  expect((await read({}, await issue({ iss: authority }))).status).toBe(503);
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
  const result = await read({ query: 'Plan' }, token, true, list);
  expect(deleted).toBe(true);
  expect(await result.json()).toMatchObject({ pages: [] });
});

it('rejects an unknown signing key without prompting the user to reconnect', async () => {
  const { read } = await fixture();
  expect((await read()).status).toBe(200);
  expect((await read({}, await issue({}, 'at+jwt', 'rotated'))).status).toBe(503);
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
    const first = (await (await read({ query }, token, true, list)).json()) as {
      pages: { id: string }[];
      cursor: string;
    };
    expect(first.pages).toHaveLength(25);
    expect(readCursor(first.cursor, ['updated', 'fts', 'like'], query)?.kind).toBe(kind);
    const next = (await (
      await read({ query, cursor: first.cursor }, token, true, list)
    ).json()) as typeof first;
    if (failFts) expect(attempts).toBe(1);
    expect(next.pages).toHaveLength(2);
    expect(next.cursor).toBeNull();
    expect(new Set([...first.pages, ...next.pages].map((p) => p.id)).size).toBe(27);
    expect(queries.map((q) => q.sql).join(' ')).not.toMatch(/count\s*\(|snippet\s*\(|substr\s*\(/i);
  },
);
