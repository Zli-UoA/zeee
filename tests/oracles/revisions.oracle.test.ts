import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';
import {
  createPage,
  createRevision,
  getRevision,
  latestRevision,
  listRevisions,
} from '../../src/server/db';
import { ensureSchema } from '../../src/server/schema';
import type { RevisionRecord } from '../../src/server/types';
import { observeHistory } from '../helpers/oracle-history';
import { sqliteD1 } from '../helpers/d1';

type Edit = { page: number; markdown: string; manual: boolean };
const law = 'revision history';
const overflow: Edit[] = Array.from({ length: 52 }, (_, index) => ({
  page: index === 1 ? 1 : 0,
  markdown: '本文',
  manual: index % 2 === 0,
}));

function model(edits: Edit[]) {
  const revisions: Array<
    Array<{ version: number; markdown: string; authorId: string | null; manual: number }>
  > = [[], []];
  return edits.map(({ page, markdown, manual }) => {
    const history = revisions[page];
    const version = history.length + 1;
    history.push({ version, markdown, authorId: manual ? 'author' : null, manual: Number(manual) });
    return {
      version,
      pages: revisions.map((entries) => ({
        latest: entries.at(-1) ?? null,
        first: entries[0] ?? null,
        listed: entries.slice(-50).reverse(),
      })),
    };
  });
}

function revisionData(revision: RevisionRecord | null) {
  if (!revision) return null;
  const { version, markdown, authorId, manual } = revision;
  return { version, markdown, authorId, manual };
}

oracleProperty({
  id: 'revision-history',
  law: {
    statement:
      'Revision numbers are per-page and increase with each save. History lists the 50 newest revisions first, and older versions stay available for preview.',
    authority:
      'README.md revision previews; src/server/db.ts createRevision, getRevision and listRevisions',
    limits:
      'Sequential saves through the database API, including unchanged text. Restore and automatic snapshot timing are outside this property.',
  },
  owns: [
    'src/server/db.ts#createRevision',
    'src/server/db.ts#getRevision',
    'src/server/db.ts#latestRevision',
    'src/server/db.ts#listRevisions',
  ],
  histories: {
    arbitrary: fc.array(
      fc.record({
        page: fc.integer({ min: 0, max: 1 }),
        markdown: fc.constantFrom('', '本文', '# title\n\nsecond line', 'a'),
        manual: fc.boolean(),
      }),
      { minLength: 1, maxLength: 52 },
    ),
    runs: 20,
    fixedSeeds: [5933],
    fixed: [{ name: 'older versions remain individually readable', history: overflow }],
  },
  model,
  async driver(edits, observe) {
    const { db, sqlite } = sqliteD1();
    try {
      await ensureSchema(db);
      sqlite.exec("INSERT INTO app_user VALUES ('author','local','author','author','Author',0,0)");
      const pages = [
        await createPage(db, 'first', 'author'),
        await createPage(db, 'second', 'author'),
      ];
      await observeHistory(edits, observe, async ({ page, markdown, manual }) => {
        const version = await createRevision(
          db,
          pages[page].id,
          markdown,
          manual ? 'author' : null,
          manual,
        );
        const histories = await Promise.all(
          pages.map(async ({ id }) => ({
            latest: revisionData(await latestRevision(db, id)),
            first: revisionData(await getRevision(db, id, 1)),
            listed: (await listRevisions(db, id)).map(revisionData),
          })),
        );
        return { version, pages: histories };
      });
    } finally {
      sqlite.close();
    }
  },
  check(_edits, trace, expected) {
    for (const [index, state] of expected.entries()) {
      const mismatch = differs(String(index), law, trace[index]?.value, state);
      if (mismatch) return mismatch;
    }
    return pass;
  },
  calibrations: [
    {
      name: 'the oldest revision disappears from preview once the list fills',
      law,
      history: { fixed: 'older versions remain individually readable' },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== '51') return entry;
          const state = entry.value as ReturnType<typeof model>[number];
          const [first, second] = state.pages;
          return { ...entry, value: { ...state, pages: [{ ...first, first: null }, second] } };
        }),
    },
  ],
});
