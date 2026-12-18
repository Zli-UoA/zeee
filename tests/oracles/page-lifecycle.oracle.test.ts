import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';
import {
  createPage,
  getPage,
  listDeletedPages,
  listLinkTargets,
  materializePage,
  PathConflictError,
  permanentlyDeletePage,
  searchPages,
  softDeletePage,
  undeletePage,
  updatePageTitle,
} from '../../src/server/db';
import { ensureSchema } from '../../src/server/schema';
import { observeHistory } from '../helpers/oracle-history';
import { sqliteD1 } from '../helpers/d1';

const paths = ['guide', 'guide/a', 'guide/ab', 'guide/a/notes', 'other', 'other/guide'];
const commands = ['create', 'rename', 'edit', 'trash', 'restore', 'purge'] as const;
type Step = { command: (typeof commands)[number]; slot: number; path: string };
type Page = { path: string; markdown: string; trashed: boolean };

const law = 'page lifecycle';
const conflictAndRestore: Step[] = [
  { command: 'create', slot: 0, path: 'guide' },
  { command: 'create', slot: 1, path: 'guide/a' },
  { command: 'trash', slot: 0, path: 'guide' },
  { command: 'create', slot: 1, path: 'guide/a' },
  { command: 'restore', slot: 0, path: 'guide' },
  { command: 'rename', slot: 1, path: 'other' },
  { command: 'restore', slot: 0, path: 'guide' },
  { command: 'create', slot: 2, path: 'other/guide' },
  { command: 'create', slot: 2, path: 'guide/a' },
  { command: 'trash', slot: 0, path: 'guide' },
  { command: 'create', slot: 2, path: 'guide/a' },
  { command: 'rename', slot: 2, path: 'other/guide' },
  { command: 'create', slot: 3, path: 'guide/ab' },
  { command: 'edit', slot: 1, path: 'guide/a' },
  { command: 'edit', slot: 1, path: 'guide/ab' },
  { command: 'trash', slot: 2, path: 'guide/a' },
  { command: 'trash', slot: 1, path: 'other' },
  { command: 'purge', slot: 1, path: 'other' },
  { command: 'restore', slot: 1, path: 'other' },
];

function searchQuery(index: number): string {
  return index % 2 === 0 ? 'guide' : 'gu';
}

function model(steps: Step[]) {
  const pages = new Map<number, Page>();
  const aliases = new Map<string, number>();

  return steps.map(({ command, slot, path }, index) => {
    const page = pages.get(slot);
    const desired = command === 'restore' ? page?.path : path;
    const collision = [...pages].some(([otherSlot, other]) => {
      if (otherSlot === slot || other.trashed || desired === undefined) return false;
      return (
        desired === other.path ||
        desired.startsWith(other.path + '/') ||
        other.path.startsWith(desired + '/')
      );
    });
    let outcome = 'skipped';
    if ((command === 'create' && !page) || (command === 'rename' && page && !page.trashed)) {
      outcome = collision ? 'conflict' : 'ok';
      if (!collision) {
        if (page && page.path !== path) aliases.set(page.path, slot);
        pages.set(slot, { path, markdown: page?.markdown ?? '', trashed: false });
      }
    }
    if (command === 'edit' && page && !page.trashed) {
      page.markdown = path;
      outcome = 'ok';
    }
    if (command === 'trash' && page && !page.trashed) {
      page.trashed = true;
      outcome = 'ok';
    }
    if (command === 'restore' && page?.trashed) {
      outcome = collision ? 'conflict' : 'ok';
      if (!collision) page.trashed = false;
    }
    if (command === 'purge' && page?.trashed) {
      pages.delete(slot);
      for (const [name, owner] of aliases) {
        if (owner === slot) aliases.delete(name);
      }
      outcome = 'ok';
    }
    const active = [...pages].filter(([, page]) => !page.trashed);
    const livePaths = new Set(active.map(([, page]) => page.path));
    const query = searchQuery(index);
    const hits = active
      .filter(([, page]) => page.path.includes(query) || page.markdown.includes(query))
      .map(([slot]) => slot)
      .sort((a, b) => a - b);
    return {
      outcome,
      active: new Map(
        active.map(([slot, page]) => [
          slot,
          {
            path: page.path,
            aliases: new Set(
              [...aliases]
                .filter(([name, owner]) => owner === slot && !livePaths.has(name))
                .map(([name]) => name),
            ),
          },
        ]),
      ),
      trash: new Map(
        [...pages].filter(([, page]) => page.trashed).map(([slot, page]) => [slot, page.path]),
      ),
      hits,
      searchComplete: true,
      hitCount: hits.length,
    };
  });
}

async function applyStep(db: D1Database, ids: Map<number, string>, { command, slot, path }: Step) {
  const id = ids.get(slot);
  try {
    if (command === 'create' && !id) {
      ids.set(slot, (await createPage(db, path, 'author')).id);
      return 'ok';
    }
    if (!id) return 'skipped';
    const active = await getPage(db, id);
    if (command === 'rename' && active) {
      await updatePageTitle(db, id, path, active.title);
      return 'ok';
    }
    if (command === 'edit' && active) {
      await materializePage(db, id, path);
      return 'ok';
    }
    if (command === 'trash' && active) {
      await softDeletePage(db, id);
      return 'ok';
    }
    if (command === 'restore' && (await undeletePage(db, id))) return 'ok';
    if (command === 'purge' && (await permanentlyDeletePage(db, id))) {
      ids.delete(slot);
      return 'ok';
    }
    return 'skipped';
  } catch (error) {
    if (error instanceof PathConflictError) return 'conflict';
    throw error;
  }
}

oracleProperty({
  id: 'page-lifecycle',
  law: {
    statement:
      'Only active paths reserve their names and prefixes. Failed changes are atomic. Trash, search and old link targets follow successful changes.',
    authority: 'README.md features; migrations/0002_path_uniqueness.sql; tests/aliases.test.ts',
    limits:
      'Canonical paths and one editor. Search checks title and body membership and cursor traversal for ASCII FTS and LIKE queries.',
  },
  owns: [
    'src/server/db.ts#createPage',
    'src/server/db.ts#updatePageTitle',
    'src/server/db.ts#softDeletePage',
    'src/server/db.ts#undeletePage',
    'src/server/db.ts#permanentlyDeletePage',
    'src/server/db.ts#listDeletedPages',
    'src/server/db.ts#listLinkTargets',
    'src/server/db.ts#searchPages',
    'src/server/db.ts#materializePage',
  ],
  histories: {
    arbitrary: fc.array(
      fc.record({
        command: fc.constantFrom(...commands),
        slot: fc.integer({ min: 0, max: 3 }),
        path: fc.constantFrom(...paths),
      }),
      { minLength: 1, maxLength: 20 },
    ),
    runs: 30,
    fixedSeeds: [9217],
    fixed: [{ name: 'conflicting restore and alias shadowing', history: conflictAndRestore }],
  },
  model,
  async driver(steps, observe) {
    const { db, sqlite } = sqliteD1();
    try {
      await ensureSchema(db);
      sqlite.exec("INSERT INTO app_user VALUES ('author','local','author','author','Author',0,0)");
      const ids = new Map<number, string>();
      await observeHistory(steps, observe, async (step, index) => {
        const outcome = await applyStep(db, ids, step);
        const slots = new Map([...ids].map(([slot, id]) => [id, slot]));
        const slotOf = (id: string) => slots.get(id) ?? -1;
        const bySlot = (a: { id: string }, b: { id: string }) => slotOf(a.id) - slotOf(b.id);
        const active = await listLinkTargets(db);
        const trash = await listDeletedPages(db);
        const query = searchQuery(index);
        let search = await searchPages(db, query, { limit: 2 });
        const hitCount = search.total;
        const hits = search.items.map(({ id }) => slotOf(id));
        // At most four live slots can match. Bound traversal even if a cursor repeats.
        for (let nextPage = 1; search.nextCursor && nextPage < 3; nextPage++) {
          search = await searchPages(db, query, { limit: 2, cursor: search.nextCursor });
          hits.push(...search.items.map(({ id }) => slotOf(id)));
        }
        return {
          outcome,
          active: new Map(
            active
              .sort(bySlot)
              .map(({ id, title, aliases }) => [
                slotOf(id),
                { path: title, aliases: new Set(aliases.sort()) },
              ]),
          ),
          trash: new Map(trash.items.sort(bySlot).map(({ id, title }) => [slotOf(id), title])),
          hits: hits.sort((a, b) => a - b),
          hitCount,
          searchComplete: search.nextCursor === null,
        };
      });
    } finally {
      sqlite.close();
    }
  },
  check(_steps, trace, expected) {
    for (const [index, state] of expected.entries()) {
      const mismatch = differs(String(index), law, trace[index]?.value, state);
      if (mismatch) return mismatch;
    }
    return pass;
  },
  calibrations: [
    {
      name: 'a conflicting restore appears to succeed',
      law,
      history: { fixed: 'conflicting restore and alias shadowing' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === '4'
            ? { ...entry, value: { ...(entry.value as object), outcome: 'ok' } }
            : entry,
        ),
    },
  ],
});
