import { randomUUID } from 'node:crypto';
import type { CloudContext } from 'void';
import { afterEach, expect, it } from 'vite-plus/test';
import { POST as list } from '../routes/api/zoo/pages';
import { POST } from '../routes/api/zoo/page';
import { sha256Hex } from '../src/server/crypto';
import {
  createPage,
  createSession,
  materializePage,
  softDeletePage,
  upsertUser,
} from '../src/server/db';
import { action } from '../pages/zoo.server';
import { sqliteD1 } from './helpers/d1';

const issuer = 'https://accounts.example.test';
const token = randomUUID() + randomUUID();
const stores: ReturnType<typeof sqliteD1>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.sqlite.close();
});

async function fixture() {
  const store = sqliteD1();
  stores.push(store);
  const { db } = store;
  const user = await upsertUser(db, {
    issuer,
    subject: 'account',
    username: 'alex',
    displayName: 'Alex',
  });
  const session = await createSession(db, user.id);
  const page = await createPage(db, 'Docs/Plan', user.id);
  const digest = await sha256Hex(token);
  async function read(overrides = {}, bearer = token, enabled = true, handler = POST) {
    const response = await handler({
      env: { DB: db, AUTHZ_ISSUER: issuer, ZOO_SYNC_TOKEN_SHA256: enabled ? digest : '' },
      header: () => {},
      req: {
        header: () => 'Bearer ' + bearer,
        json: async () => ({ issuer, subject: 'account', page_id: page.id, ...overrides }),
      },
      json: (data: unknown, status = 200) => Response.json(data, { status }),
    } as unknown as CloudContext);
    return response as Response;
  }
  const origin = 'https://zeee.example.test';
  async function change(operation: string, account = user.id, caller = origin) {
    return (await action({
      env: { DB: db, PUBLIC_ORIGIN: origin, ZOO_SYNC_TOKEN_SHA256: digest },
      req: {
        header: (name: string) => (name === 'origin' ? caller : '__Host-zeee_session=' + session),
        parseBody: async () => ({ action: operation, user: account }),
      },
      text: (text: string, status: number) => new Response(text, { status }),
      redirect: (url: string, status: number) => Response.redirect(url, status),
    } as unknown as CloudContext)) as Response;
  }
  return { db, page, read, change };
}

it('returns only the selected active page and reflects subsequent edits', async () => {
  const { db, page, read, change } = await fixture();
  expect((await change('connect')).status).toBe(303);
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

it('requires the configured service credential and the exact registered AuthZ identity', async () => {
  const { read, change } = await fixture();
  expect((await change('connect', undefined, 'https://other.test')).status).toBe(403);
  expect((await change('connect', 'other-user')).status).toBe(403);
  expect((await read()).status).toBe(403);
  expect((await change('connect')).status).toBe(303);
  expect((await read({}, token, false)).status).toBe(503);
  expect((await read({}, token + 'X')).status).toBe(401);
  expect((await read({ issuer: 'https://other.test' })).status).toBe(403);
  expect((await read({ subject: 'alex' })).status).toBe(403);
});

it('lists and searches other authors without exposing bodies and respects revocation', async () => {
  const { db, read, change } = await fixture();
  expect((await change('connect')).status).toBe(303);
  const other = await upsertUser(db, {
    issuer,
    subject: 'other',
    username: 'bob',
    displayName: 'Bob',
  });
  const page = await createPage(db, 'Meeting', other.id);
  await materializePage(db, page.id, 'Private content');
  for (const query of ['', 'Meeting']) {
    const res = await read({ query }, token, true, list);
    const data = (await res.json()) as { pages: unknown[] };
    expect(data.pages).toContainEqual({ id: page.id, title: 'Meeting', author: 'Bob' });
  }
  expect((await read({ page_id: page.id })).status).toBe(200);
  expect((await change('disconnect')).status).toBe(303);
  expect((await read()).status).toBe(403);
  expect((await read({ query: '' }, token, true, list)).status).toBe(403);
});
