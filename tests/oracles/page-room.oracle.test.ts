import { differs, oracleProperty, pass } from '@tanstack/oracles';
import fc from 'fast-check';
import * as Y from 'yjs';
import { decodeBase64, encodeBase64 } from '../../src/shared/base64';
import { observeHistory } from '../helpers/oracle-history';
import { readState, send, setup } from '../helpers/page-room';

const updates = ['first', 'next', 'delete'] as const;
type Update = (typeof updates)[number];
type Step = { update: Update; failWrite: boolean } | { restart: true } | { sync: true };

const law = 'durable editing';
const retryAcrossRestart: Step[] = [
  { update: 'next', failWrite: false },
  { update: 'next', failWrite: false },
  { restart: true },
  { update: 'next', failWrite: false },
  { update: 'first', failWrite: true },
  { restart: true },
  { update: 'first', failWrite: false },
  { sync: true },
  { update: 'delete', failWrite: false },
  { restart: true },
  { sync: true },
  { update: 'delete', failWrite: false },
];

const failedInsertAndDeletionReplay: Step[] = [
  { update: 'first', failWrite: true },
  { sync: true },
  { update: 'first', failWrite: false },
  { update: 'first', failWrite: false },
  { restart: true },
  { update: 'first', failWrite: false },
  { update: 'delete', failWrite: false },
  { update: 'delete', failWrite: false },
  { sync: true },
];

function model(steps: Step[]) {
  const committed = new Set<Update>();
  return steps.map((step, index) => {
    const replies: Array<{ message: { type: string; clientSeq: number }; rows: number }> = [];
    const broadcasts: Array<{ type: string; update: Update }> = [];
    if ('update' in step) {
      const isNew = !committed.has(step.update);
      const failed = isNew && step.failWrite;
      if (isNew && !failed) {
        committed.add(step.update);
        broadcasts.push({ type: 'update', update: step.update });
      }
      replies.push({
        message: { type: failed ? 'nack' : 'ack', clientSeq: index + 1 },
        rows: committed.size,
      });
    }
    // The second insertion depends on the first. Deleting the first character
    // leaves the second in place once both insertions have been received.
    const text = committed.has('first')
      ? (committed.has('delete') ? '' : 'A') + (committed.has('next') ? 'B' : '')
      : '';
    const syncReplies = 'sync' in step ? [{ type: 'sync', text }] : [];
    return { rows: committed.size, text, replies, broadcasts, syncReplies };
  });
}

function encodeUpdates() {
  const doc = new Y.Doc();
  const changes: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => changes.push(update));
  const text = doc.getText('markdown');
  text.insert(0, 'A');
  text.insert(1, 'B');
  text.delete(0, 1);
  doc.destroy();
  return { first: changes[0], next: changes[1], delete: changes[2] };
}

oracleProperty({
  id: 'page-room',
  law: {
    statement:
      'New edits are logged before acknowledgement and broadcast once. Failed writes leave the document unchanged, and reconnecting clients catch up to committed edits, including after a restart.',
    authority: 'README.md collaborative editing; durable-objects/page-room.ts update protocol',
    limits:
      'One causal edit stream, mocked Durable Object storage, and failures on the log insert. No alarm, compaction, or network timing.',
  },
  owns: [
    'durable-objects/page-room.ts#PageRoomObject.webSocketMessage',
    'durable-objects/page-room.ts#PageRoomObject.load',
  ],
  histories: {
    arbitrary: fc.array(
      fc.oneof(
        fc.record({ update: fc.constantFrom(...updates), failWrite: fc.boolean() }),
        fc.record({ restart: fc.constant(true as const) }),
        fc.record({ sync: fc.constant(true as const) }),
      ),
      { minLength: 1, maxLength: 18 },
    ),
    runs: 40,
    fixedSeeds: [5071],
    fixed: [
      { name: 'out-of-order retry across restart', history: retryAcrossRestart },
      { name: 'failed insert and deletion replay', history: failedInsertAndDeletionReplay },
    ],
  },
  model,
  async driver(steps, observe) {
    const encoded = encodeUpdates();
    const updateNames = new Map(updates.map((name) => [encodeBase64(encoded[name]), name]));
    let room = setup();
    const reconnectingClient = new Y.Doc();
    try {
      await observeHistory(steps, observe, async (step, index) => {
        const replies: Array<{ message: unknown; rows: number }> = [];
        const syncReplies: Array<{ type: unknown; text: string }> = [];
        if ('restart' in step) {
          room = setup(room.rows);
        }
        const broadcastsBefore = room.broadcast.mock.calls.length;
        if ('update' in step) {
          const current = room;
          current.send.mockImplementation((wire: string) => {
            replies.push({ message: JSON.parse(wire), rows: current.rows.length });
          });
          const exec = current.exec.getMockImplementation()!;
          if (step.failWrite) {
            current.exec.mockImplementation((sql, ...args) => {
              if (sql.startsWith('INSERT INTO doc_update')) throw new Error('disk full');
              return exec(sql, ...args);
            });
          }
          try {
            await send(current, encoded[step.update], index + 1);
          } finally {
            current.exec.mockImplementation(exec);
          }
        }
        if ('sync' in step) {
          const socket = {
            send(wire: string) {
              const { type, update } = JSON.parse(wire) as { type: unknown; update: string };
              Y.applyUpdate(reconnectingClient, decodeBase64(update));
              syncReplies.push({ type, text: reconnectingClient.getText('markdown').toJSON() });
            },
          } as WebSocket;
          await room.room.webSocketMessage(
            socket,
            JSON.stringify({
              type: 'sync',
              stateVector: encodeBase64(Y.encodeStateVector(reconnectingClient)),
            }),
          );
        }
        return {
          rows: room.rows.length,
          text: await readState(room),
          replies,
          syncReplies,
          broadcasts: room.broadcast.mock.calls.slice(broadcastsBefore).map(([wire]) => {
            const { type, update } = JSON.parse(wire) as { type: unknown; update: string };
            return { type, update: updateNames.get(update) };
          }),
        };
      });
    } finally {
      reconnectingClient.destroy();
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
      name: 'acknowledgement without a durable row',
      law,
      history: { fixed: 'out-of-order retry across restart' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === '0'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  replies: [{ message: { type: 'ack', clientSeq: 1 }, rows: 0 }],
                },
              }
            : entry,
        ),
    },
    {
      name: 'reconnecting client receives no sync reply',
      law,
      history: { fixed: 'out-of-order retry across restart' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === '10'
            ? { ...entry, value: { ...(entry.value as object), syncReplies: [] } }
            : entry,
        ),
    },
  ],
});
