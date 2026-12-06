import { differs, oracleProperty, pass, withinTurns } from '@tanstack/oracles';
import { IDBFactory } from 'fake-indexeddb';
import fc from 'fast-check';
import { vi } from 'vite-plus/test';
import { PendingUpdateStore, type StoredUpdate } from '../../src/client/persistence';

import { observeHistory } from '../helpers/oracle-history';
const scopes: StoredUpdate['scope'][] = [
  ['alice', 'one'],
  ['alice', 'two'],
  ['bob', 'one'],
];
const commands = ['put', 'ack', 'duplicate ack'] as const;
type Step = { command: (typeof commands)[number]; scope: number; session: number; update: number };

const law = 'outbox checkpoints';
const multipleSessions: Step[] = [
  { command: 'put', scope: 0, session: 0, update: 0 },
  { command: 'put', scope: 0, session: 0, update: 1 },
  { command: 'put', scope: 0, session: 1, update: 0 },
  { command: 'put', scope: 1, session: 0, update: 0 },
  { command: 'put', scope: 2, session: 0, update: 0 },
  { command: 'duplicate ack', scope: 0, session: 0, update: 1 },
  { command: 'ack', scope: 0, session: 0, update: 0 },
];

const lastAcknowledgement: Step[] = [
  { command: 'put', scope: 0, session: 0, update: 0 },
  { command: 'put', scope: 0, session: 0, update: 1 },
  { command: 'duplicate ack', scope: 0, session: 0, update: 0 },
  { command: 'ack', scope: 0, session: 0, update: 1 },
];

function checkpointBytes(index: number): [number, number] {
  return [index, 255 - index];
}

function entry({ scope, session, update }: Step): StoredUpdate {
  const sessionId = `${scope}-${session}`;
  const id = `${sessionId}-${update}`;
  return { id, sessionId, scope: scopes[scope], update: id };
}

function model(steps: Step[]) {
  const updates = new Map<string, StoredUpdate>();
  const latest = new Map<string, number>();
  return steps.map((step, index) => {
    const row = entry(step);
    if (step.command === 'put') {
      updates.set(row.id, row);
      latest.set(row.sessionId, index);
    } else {
      updates.delete(row.id);
    }
    return scopes.map(([userId, pageId]) => {
      const scoped = [...updates.values()].filter(
        ({ scope }) => scope[0] === userId && scope[1] === pageId,
      );
      const sessionsWithWork = new Set(scoped.map(({ sessionId }) => sessionId));
      return {
        updates: new Set(scoped),
        checkpoints: [...sessionsWithWork]
          .map((sessionId) => latest.get(sessionId)!)
          .sort((a, b) => a - b)
          .map(checkpointBytes),
      };
    });
  });
}

oracleProperty({
  id: 'pending-updates',
  law: {
    statement:
      'Acknowledgement removes only its update. The latest checkpoint per session is retained until that session has no updates, and each user and page sees only its own data.',
    authority: 'src/client/persistence.ts acknowledgement and checkpoint cleanup',
    limits:
      'IndexedDB via fake-indexeddb, with unique session IDs and simultaneous repeated acknowledgements.',
  },
  owns: [
    'src/client/persistence.ts#PendingUpdateStore.load',
    'src/client/persistence.ts#PendingUpdateStore.put',
    'src/client/persistence.ts#PendingUpdateStore.remove',
  ],
  histories: {
    arbitrary: fc.array(
      fc.record({
        command: fc.constantFrom(...commands),
        scope: fc.integer({ min: 0, max: 2 }),
        session: fc.integer({ min: 0, max: 1 }),
        update: fc.integer({ min: 0, max: 2 }),
      }),
      { minLength: 1, maxLength: 20 },
    ),
    runs: 25,
    fixedSeeds: [8111],
    fixed: [
      { name: 'duplicate ack with remaining updates in several scopes', history: multipleSessions },
      { name: 'last acknowledgement drops the checkpoint', history: lastAcknowledgement },
    ],
  },
  model,
  async driver(steps, observe) {
    vi.stubGlobal('indexedDB', new IDBFactory());
    try {
      const stores = scopes.map(([user, page]) => new PendingUpdateStore(user, page));
      async function exercise(step: Step, index: number) {
        const store = stores[step.scope];
        const row = entry(step);
        if (step.command === 'put') {
          await store.put(row, Uint8Array.from(checkpointBytes(index)));
        } else if (step.command === 'duplicate ack') {
          await Promise.all([store.remove(row), store.remove(row)]);
        } else {
          await store.remove(row);
        }
        const state = await Promise.all(stores.map((store) => store.load()));
        return state.map(({ updates, states }) => ({
          updates: new Set(updates),
          checkpoints: states.map((bytes) => [...bytes]).sort((a, b) => a[0] - b[0]),
        }));
      }
      await observeHistory(steps, observe, async (step, index) => {
        const result = exercise(step, index);
        // fake-indexeddb queues work on setImmediate and performs no external I/O.
        if (!(await withinTurns(result, 128)))
          throw new Error('IndexedDB operation did not settle');
        return result;
      });
    } finally {
      vi.unstubAllGlobals();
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
      name: 'duplicate ack clears a checkpoint that still has a pending edit',
      law,
      history: { fixed: 'duplicate ack with remaining updates in several scopes' },
      corrupt: (trace) =>
        trace.map((observation) => {
          if (observation.checkpoint !== '5' || !Array.isArray(observation.value))
            return observation;
          const [first, ...other] = observation.value as ReturnType<typeof model>[number];
          return {
            ...observation,
            value: [{ ...first, checkpoints: [checkpointBytes(2)] }, ...other],
          };
        }),
    },
  ],
});
