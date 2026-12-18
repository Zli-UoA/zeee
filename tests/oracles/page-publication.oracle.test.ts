import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';
import { vi } from 'vite-plus/test';
import * as Y from 'yjs';
import { ensureSchema } from '../../src/server/schema';
import { sqliteD1 } from '../helpers/d1';
import { observeHistory } from '../helpers/oracle-history';
import { send, setup, writes, type PageRoomStorageMeta } from '../helpers/page-room';

const seconds = 1_000;
const law = 'saved edits reach search';
type History = { first: string; second: string; last: string; pause: number; restart: boolean };

function timeline({ first, second, last, pause, restart }: History) {
  return [
    { at: 0, edit: first },
    { at: 10 },
    { at: 10 + pause, edit: second },
    { at: 20 + pause },
    { at: 20 + pause, edit: last },
    { at: 30 + pause },
    { at: 69, restart },
    { at: 70 },
  ];
}

oracleProperty({
  id: 'page-publication',
  law: {
    statement:
      'Edits are materialized after the debounce even while FTS is throttled. The latest saved edit becomes searchable when the indexing interval ends, including when editing stops, without changing the last edit time.',
    authority:
      'README.md collaborative editing and trigram search; src/server/db.ts materializePage',
    limits:
      'One page and one editor, a controlled Durable Object alarm, and SQLite-backed FTS. Revisions, alarm retries and log compaction are outside this property.',
  },
  owns: [
    'durable-objects/page-room.ts#PageRoomObject.alarm',
    'durable-objects/page-room.ts#PageRoomObject.saveUpdate',
    'durable-objects/page-room.ts#PageRoomObject.scheduleMaterializeAlarm',
    'src/server/db.ts#materializePage',
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.constantFrom('amber', 'orange'),
      second: fc.constantFrom('violet', 'copper'),
      last: fc.constantFrom('indigo', 'silver'),
      pause: fc.integer({ min: 1, max: 20 }),
      restart: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [4109],
    fixed: [
      {
        name: 'last edit reaches search without another write',
        history: { first: 'amber', second: 'violet', last: 'indigo', pause: 1, restart: false },
      },
      {
        name: 'a restart preserves the pending refresh and last edit time',
        history: { first: 'amber', second: 'violet', last: 'indigo', pause: 1, restart: true },
      },
    ],
  },
  model({ first, second, last, pause }) {
    return [
      ['', [], 0],
      [first, [first], 10],
      [first, [first], 10],
      [second, [first], 20 + pause],
      [second, [first], 20 + pause],
      [last, [first], 30 + pause],
      [last, [first], 30 + pause],
      [last, [last], 30 + pause],
    ];
  },
  async driver(history, observe) {
    const actual =
      await vi.importActual<typeof import('../../src/server/db')>('../../src/server/db');
    const { db, sqlite } = sqliteD1();
    const doc = new Y.Doc();
    const start = 120 * seconds;
    let now = start;
    let alarmAt: number | undefined;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    writes.materialize.mockImplementation(async (...args) => {
      await actual.materializePage(...args);
      return undefined;
    });
    try {
      await ensureSchema(db);
      sqlite.exec("INSERT INTO app_user VALUES ('author','local','author','author','Author',0,0)");
      const page = await actual.createPage(db, 'room', 'author');
      // A restart shares the DO storage rows/meta but gets no ctx.id.name,
      // like an alarm-only wake: the room must restore its page id itself.
      let meta: PageRoomStorageMeta | undefined;
      function openRoom(rows: Uint8Array[] = []) {
        const harness = setup(rows, undefined, undefined, {
          db,
          pageId: page.id,
          ...(meta ? { meta, idName: undefined } : {}),
        });
        meta = harness.meta;
        harness.setAlarm.mockImplementation(async (at) => {
          alarmAt = at;
        });
        return harness;
      }
      let harness = openRoom();
      await observeHistory(timeline(history), observe, async ({ at, edit, restart }, index) => {
        const until = start + at * seconds;
        for (let fired = 0; alarmAt !== undefined && alarmAt <= until; fired++) {
          if (fired === 8) throw new Error('Alarm repeatedly scheduled within the same step');
          now = Math.max(now, alarmAt);
          alarmAt = undefined;
          await harness.room.alarm();
        }
        now = until;
        if (restart) harness = openRoom(harness.rows);
        if (edit !== undefined) {
          const before = Y.encodeStateVector(doc);
          const text = doc.getText('markdown');
          doc.transact(() => {
            text.delete(0, text.length);
            text.insert(0, edit);
          });
          await send(harness, Y.encodeStateAsUpdate(doc, before), index + 1);
        }
        const saved = await actual.getPage(db, page.id);
        const hits: string[] = [];
        for (const query of [history.first, history.second, history.last]) {
          const result = await actual.searchPages(db, query);
          if (result.items.some(({ id }) => id === page.id)) hits.push(query);
        }
        return [saved?.markdown, hits, saved && (saved.updatedAt - start) / seconds];
      });
    } finally {
      writes.materialize.mockReset();
      writes.materialize.mockResolvedValue(undefined);
      clock.mockRestore();
      doc.destroy();
      sqlite.close();
    }
  },
  check(_history, trace, expected) {
    for (const [index, state] of expected.entries()) {
      const mismatch = differs(String(index), law, trace[index]?.value, state);
      if (mismatch) return mismatch;
    }
    return pass;
  },
  calibrations: [
    {
      name: 'search remains on the first edit after the indexing interval',
      law,
      history: { fixed: 'last edit reaches search without another write' },
      corrupt: (trace, { first, last, pause }) =>
        trace.map((entry) =>
          entry.checkpoint === '7' ? { ...entry, value: [last, [first], 30 + pause] } : entry,
        ),
    },
  ],
});
