import { vi } from 'vite-plus/test';
import * as Y from 'yjs';
import { encodeBase64 } from '../../src/shared/base64';
import type { Env } from '../../src/server/types';

const writes = vi.hoisted(() => ({
  materialize: vi.fn(
    async (
      _db: D1Database,
      _pageId: string,
      _markdown: string,
      _actorId?: string | null,
      _updateSearch?: boolean,
    ) => undefined,
  ),
  revision: vi.fn(
    async (
      _db: unknown,
      _pageId: string,
      _markdown: string,
      _actorId: string | null,
      _manual: boolean,
    ) => 2,
  ),
  latest: vi.fn(async () => null),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      protected ctx: DurableObjectState,
      protected env: Env,
    ) {}
  },
}));
vi.mock('void/durable', () => ({ defineDurableObject: (definition: unknown) => definition }));
vi.mock('../../src/server/db', () => ({
  createRevision: writes.revision,
  latestRevision: writes.latest,
  materializePage: writes.materialize,
}));

import { PageRoomObject } from '../../durable-objects/page-room';

export { writes };

/**
 * The doc_page/doc_search rows a real room persists in DO storage. Pass the
 * same object to a recreated setup() to simulate a restart against the same
 * storage without ctx.id.name, like an alarm-only wake.
 */
export type PageRoomStorageMeta = {
  pageId: string | null;
  lastSearchAt: number | null;
  searchDirty: boolean;
};

export function setup(
  initial: Uint8Array[] = [],
  initialSnapshot?: Uint8Array,
  connected?: WebSocket[],
  options?: {
    db?: D1Database;
    pageId?: string;
    meta?: PageRoomStorageMeta;
    // Explicitly passing undefined simulates a wake where id.name is absent.
    idName?: string | null | undefined;
  },
) {
  let snapshot = initialSnapshot ?? null;
  const rows = [...initial];
  const meta: PageRoomStorageMeta = options?.meta ?? {
    pageId: null,
    lastSearchAt: null,
    searchDirty: true,
  };
  const exec = vi.fn((query: string, ...args: unknown[]) => {
    if (query.startsWith('INSERT INTO doc_update')) rows.push(args[0] as Uint8Array);
    if (query.startsWith('DELETE FROM doc_update')) rows.length = 0;
    if (query.startsWith('INSERT INTO doc_snapshot')) snapshot = args[0] as Uint8Array;
    if (query.startsWith('INSERT INTO doc_page')) meta.pageId = args[0] as string;
    if (query.startsWith('INSERT INTO doc_search')) {
      meta.lastSearchAt = args[0] as number;
      meta.searchDirty = args[1] !== 0;
    }
    return {
      toArray: () => {
        if (query.startsWith('SELECT COUNT(*) AS count, MAX(seq)')) {
          return [{ count: rows.length, max_seq: rows.length || null }];
        }
        if (query.startsWith('SELECT data')) return rows.map((data) => ({ data }));
        if (query.startsWith('SELECT state')) {
          return snapshot ? [{ state: snapshot, created_at: Date.now() }] : [];
        }
        if (query.startsWith('SELECT page_id')) {
          return meta.pageId ? [{ page_id: meta.pageId }] : [];
        }
        if (query.startsWith('SELECT last_search_at')) {
          return meta.lastSearchAt === null
            ? []
            : [{ last_search_at: meta.lastSearchAt, dirty: meta.searchDirty ? 1 : 0 }];
        }
        return [];
      },
    };
  });
  const transactionSync = vi.fn(<T>(work: () => T): T => {
    const previousRows = [...rows];
    const previousSnapshot = snapshot;
    try {
      return work();
    } catch (error) {
      rows.length = 0;
      rows.push(...previousRows);
      snapshot = previousSnapshot;
      throw error;
    }
  });
  const setAlarm = vi.fn<(at: number) => Promise<void>>().mockResolvedValue(undefined);
  const broadcast = vi.fn<(wire: string) => void>();
  const peer = { send: broadcast } as unknown as WebSocket;
  const send = vi.fn();
  const socket = {
    send,
    deserializeAttachment: () => null,
  } as unknown as WebSocket;
  const ctx = {
    id: {
      name:
        options && 'idName' in options
          ? (options.idName ?? undefined)
          : (options?.pageId ?? 'page-1'),
    },
    storage: {
      sql: { exec },
      transactionSync,
      setAlarm,
    },
    getWebSockets: () => connected ?? [socket, peer],
  } as unknown as DurableObjectState;
  const room = new PageRoomObject(ctx, { DB: options?.db } as Env);
  return {
    room,
    rows,
    socket,
    send,
    broadcast,
    exec,
    transactionSync,
    ctx,
    setAlarm,
    meta,
    snapshot: () => snapshot,
  };
}

export function updateFrom(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('markdown').insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

export async function send(harness: ReturnType<typeof setup>, update: Uint8Array, clientSeq = 1) {
  await harness.room.webSocketMessage(
    harness.socket,
    JSON.stringify({
      type: 'update',
      update: encodeBase64(update),
      clientSeq,
    }),
  );
}

export async function readStateBytes(harness: ReturnType<typeof setup>): Promise<Uint8Array> {
  const response = await harness.room.fetch(
    new Request('https://zeee.test/api/pages/page-1/state', {
      headers: { 'x-zeee-user': 'user-1' },
    }),
  );
  return new Uint8Array(await response.arrayBuffer());
}

export async function readState(harness: ReturnType<typeof setup>): Promise<string> {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, await readStateBytes(harness));
  const text = doc.getText('markdown').toJSON();
  doc.destroy();
  return text;
}
