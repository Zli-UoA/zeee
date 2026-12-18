import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import * as Y from 'yjs';
import { decodeBase64, encodeBase64 } from '../src/shared/base64';

import { readState, readStateBytes, send, setup, updateFrom, writes } from './helpers/page-room';

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function importRequest(body: ArrayBuffer, headers: Record<string, string> = {}): Request {
  return new Request('https://zeee.test/api/pages/page-1/import-state', {
    method: 'POST',
    headers: { 'x-zeee-user': 'user-1', ...headers },
    body,
  });
}

function replaceRequest(markdown: string): Request {
  return new Request('https://zeee.test/api/pages/page-1/replace', {
    method: 'POST',
    headers: { 'x-zeee-user': 'user-1' },
    body: JSON.stringify({ markdown }),
  });
}

function snapshotRequest(): Request {
  return new Request('https://zeee.test/api/pages/page-1/snapshot', {
    method: 'POST',
    headers: { 'x-zeee-user': 'user-1' },
  });
}

beforeEach(() => {
  writes.materialize.mockReset();
  writes.materialize.mockResolvedValue(undefined);
  writes.revision.mockReset();
  writes.revision.mockResolvedValue(2);
  writes.latest.mockReset();
  writes.latest.mockResolvedValue(null);
});

describe('PageRoom durable acknowledgements', () => {
  it('nacks malformed Yjs data without saving or broadcasting it', async () => {
    const harness = setup();
    await send(harness, new Uint8Array([255]));
    expect(harness.rows).toHaveLength(0);
    expect(harness.broadcast).not.toHaveBeenCalled();
    expect(harness.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'nack', clientSeq: 1 }));
  });

  it('does not expose replacement text when its durable write fails', async () => {
    const harness = setup([updateFrom('original')]);
    expect(await readState(harness)).toBe('original');
    harness.exec.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(
      harness.room.fetch(
        new Request('https://zeee.test/api/pages/page-1/replace', {
          method: 'POST',
          headers: { 'x-zeee-user': 'user-1' },
          body: JSON.stringify({ markdown: 'replacement' }),
        }),
      ),
    ).rejects.toThrow('disk full');
    expect(await readState(harness)).toBe('original');
    expect(harness.rows).toHaveLength(1);
    expect(harness.broadcast).not.toHaveBeenCalled();
  });

  it('preserves legacy updates without clientSeq and the existing sync response', async () => {
    const harness = setup();
    await harness.room.webSocketMessage(
      harness.socket,
      JSON.stringify({
        type: 'update',
        update: encodeBase64(updateFrom('legacy')),
      }),
    );
    expect(harness.rows).toHaveLength(1);
    expect(harness.send).not.toHaveBeenCalled();
    const empty = new Y.Doc();
    await harness.room.webSocketMessage(
      harness.socket,
      JSON.stringify({
        type: 'sync',
        stateVector: encodeBase64(Y.encodeStateVector(empty)),
      }),
    );
    const response = JSON.parse(vi.mocked(harness.send).mock.calls[0][0] as string);
    Y.applyUpdate(empty, decodeBase64(response.update));
    expect(response.type).toBe('sync');
    expect(empty.getText('markdown').toJSON()).toBe('legacy');
    empty.destroy();
  });

  it('imports a raw Yjs state and keeps it after a restart', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');

    const state = updateFrom('imported');
    const response = await harness.room.fetch(importRequest(arrayBuffer(state)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ by: 'someone', version: 2 });
    expect(await readState(harness)).toBe('imported');
    // The old update log is replaced by the imported snapshot.
    expect(harness.rows).toHaveLength(0);
    expect(harness.snapshot()).toEqual(state);

    const restarted = setup([], harness.snapshot()!);
    expect(await readState(restarted)).toBe('imported');
  });

  it('preserves the source client ids when importing state', async () => {
    const source = new Y.Doc();
    source.getText('markdown').insert(0, 'client ids');
    const state = Y.encodeStateAsUpdate(source);
    source.destroy();

    const harness = setup([], undefined, []);
    const response = await harness.room.fetch(importRequest(arrayBuffer(state)));
    expect(response.status).toBe(200);
    // A re-encoded state is byte-for-byte the imported one only when the
    // original client ids and structs survive the import.
    expect(await readStateBytes(harness)).toEqual(state);
  });

  it('rejects invalid bytes with 400 without changing the state or log', async () => {
    const harness = setup([updateFrom('original')], undefined, []);
    expect(await readState(harness)).toBe('original');

    const response = await harness.room.fetch(importRequest(arrayBuffer(new Uint8Array([255]))));
    expect(response.status).toBe(400);
    expect(await readState(harness)).toBe('original');
    expect(harness.rows).toHaveLength(1);
    expect(harness.snapshot()).toBeNull();
  });

  it('rejects oversized imports with 413 before reading the body', async () => {
    const harness = setup([updateFrom('original')], undefined, []);
    const response = await harness.room.fetch(
      importRequest(arrayBuffer(new Uint8Array([0, 0])), {
        'content-length': String(5 * 1024 * 1024 + 1),
      }),
    );
    expect(response.status).toBe(413);
    expect(await readState(harness)).toBe('original');
    expect(harness.rows).toHaveLength(1);
  });

  it('rejects an oversized streamed body even without a content-length header', async () => {
    const harness = setup([updateFrom('original')], undefined, []);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1));
        controller.close();
      },
    });
    const init = {
      method: 'POST',
      headers: { 'x-zeee-user': 'user-1' },
      body,
      duplex: 'half',
    } as unknown as RequestInit;
    const response = await harness.room.fetch(
      new Request('https://zeee.test/api/pages/page-1/import-state', init),
    );
    expect(response.status).toBe(413);
    expect(await readState(harness)).toBe('original');
    expect(harness.rows).toHaveLength(1);
  });

  it('refuses to import while a websocket client is connected', async () => {
    const harness = setup([updateFrom('original')]);
    const before = await readStateBytes(harness);
    const response = await harness.room.fetch(importRequest(arrayBuffer(updateFrom('imported'))));
    expect(response.status).toBe(409);
    expect(await readStateBytes(harness)).toEqual(before);
    expect(harness.rows).toHaveLength(1);
    expect(harness.snapshot()).toBeNull();
    expect(harness.transactionSync).not.toHaveBeenCalled();
    expect(harness.broadcast).not.toHaveBeenCalled();
  });

  it('nacks client updates while an import is in progress', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(input) {
        controller = input;
      },
    });
    const init = {
      method: 'POST',
      headers: { 'x-zeee-user': 'user-1' },
      body: stream,
      duplex: 'half',
    } as unknown as RequestInit;
    const importing = harness.room.fetch(
      new Request('https://zeee.test/api/pages/page-1/import-state', init),
    );
    await Promise.resolve();
    await send(harness, updateFrom('stale'), 7);
    expect(harness.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'nack', clientSeq: 7 }));
    expect(await readState(harness)).toBe('old');

    controller.enqueue(updateFrom('imported'));
    controller.close();
    expect((await importing).status).toBe(200);
    expect(await readState(harness)).toBe('imported');
  });

  it('rolls back the storage swap when a write inside the transaction fails', async () => {
    const harness = setup([updateFrom('original')], undefined, []);
    expect(await readState(harness)).toBe('original');
    const exec = harness.exec.getMockImplementation()!;
    harness.exec.mockImplementation((query: string, ...args: unknown[]) => {
      if (query.startsWith('INSERT INTO doc_snapshot')) throw new Error('disk full');
      return exec(query, ...args);
    });
    await expect(
      harness.room.fetch(importRequest(arrayBuffer(updateFrom('imported')))),
    ).rejects.toThrow('disk full');
    expect(await readState(harness)).toBe('original');
    expect(harness.rows).toHaveLength(1);
    expect(harness.snapshot()).toBeNull();
  });

  it('awaits an in-flight replace before materializing the imported state', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const replaceStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    writes.materialize.mockImplementationOnce(async () => {
      started();
      await gate;
    });

    const replacing = harness.room.fetch(replaceRequest('replacement'));
    await replaceStarted;
    const importing = harness.room.fetch(importRequest(arrayBuffer(updateFrom('imported'))));
    release();
    const [replaceResponse, importResponse] = await Promise.all([replacing, importing]);

    expect(replaceResponse.status).toBe(200);
    expect(importResponse.status).toBe(200);
    // The replacement's D1 write happens first, but the import wins the final
    // write instead of racing it.
    expect(writes.materialize.mock.calls.map((call) => call[2])).toEqual([
      'replacement',
      'imported',
    ]);
    expect(writes.revision.mock.calls.map((call) => call[2])).toEqual(['replacement', 'imported']);
    expect(await readState(harness)).toBe('imported');
  });

  it('rejects replace and snapshot queued while an import is materializing', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    writes.materialize.mockImplementationOnce(async (_db, _pageId, markdown) => {
      if (markdown !== 'imported') return;
      started();
      await gate;
    });

    const importing = harness.room.fetch(importRequest(arrayBuffer(updateFrom('imported'))));
    await importStarted;
    const replacing = harness.room.fetch(replaceRequest('replacement'));
    const snapshotting = harness.room.fetch(snapshotRequest());
    release();
    const [importResponse, replaceResponse, snapshotResponse] = await Promise.all([
      importing,
      replacing,
      snapshotting,
    ]);

    expect(importResponse.status).toBe(200);
    expect(replaceResponse.status).toBe(409);
    expect(snapshotResponse.status).toBe(409);
    expect(writes.materialize.mock.calls.map((call) => call[2])).toEqual(['imported']);
    expect(writes.revision.mock.calls.map((call) => call[2])).toEqual(['imported']);
    expect(await readState(harness)).toBe('imported');
  });

  it('schedules an alarm when a D1 write fails after the import swap', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');
    writes.materialize.mockRejectedValueOnce(new Error('D1 down'));

    await expect(
      harness.room.fetch(importRequest(arrayBuffer(updateFrom('imported')))),
    ).rejects.toThrow('D1 down');
    expect(harness.setAlarm.mock.calls).toHaveLength(1);
    expect(await readState(harness)).toBe('imported');
  });

  it('restores the page id from storage when an alarm wakes a room without id.name', async () => {
    const harness = setup([], undefined, [], { pageId: 'page-1' });
    expect(await readState(harness)).toBe('');
    await send(harness, updateFrom('persisted page'));

    const restarted = setup(harness.rows, undefined, [], {
      meta: harness.meta,
      idName: undefined,
    });
    await restarted.room.alarm();
    expect(writes.materialize).toHaveBeenLastCalledWith(
      undefined,
      'page-1',
      'persisted page',
      null,
      true,
    );
  });

  it('fails the alarm when rescheduling the search refresh fails, so it can retry', async () => {
    const harness = setup();
    await send(harness, updateFrom('first'));
    await harness.room.alarm();

    await send(harness, updateFrom('second'));
    harness.setAlarm.mockRejectedValueOnce(new Error('alarm storage down'));
    await expect(harness.room.alarm()).rejects.toThrow('alarm storage down');

    // The runtime retry re-materializes and reschedules the refresh.
    await harness.room.alarm();
    expect(harness.setAlarm.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('does not schedule a search rebuild after replace already refreshed search', async () => {
    const harness = setup([updateFrom('old')], undefined, []);
    expect(await readState(harness)).toBe('old');

    const response = await harness.room.fetch(replaceRequest('replacement'));
    expect(response.status).toBe(200);
    expect(harness.setAlarm.mock.calls).toHaveLength(1);

    await harness.room.alarm();
    // No further reservation: the pending alarm finds search already clean.
    expect(harness.setAlarm.mock.calls).toHaveLength(1);
    expect(writes.materialize.mock.calls.at(-1)?.[4]).toBe(false);
  });

  it('keeps search pending for an edit that arrives during materialization', async () => {
    const harness = setup();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await send(harness, updateFrom('first'));

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const materializeStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      writes.materialize.mockImplementationOnce(async () => {
        started();
        await gate;
      });

      const alarming = harness.room.alarm();
      await materializeStarted;
      // An edit lands while the alarm is still waiting on D1. It must not be
      // treated as already reflected by the in-flight search update.
      await send(harness, updateFrom('second'));
      release();
      await alarming;

      // Once the indexing interval ends, the latest text reaches search even
      // though no further edits arrive.
      now += 61_000;
      await harness.room.alarm();
      const last = writes.materialize.mock.calls.at(-1)!;
      expect(String(last[2])).toContain('second');
      expect(last[4]).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});
