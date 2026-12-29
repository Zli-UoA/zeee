import type { CloudContext } from 'void';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../src/server/auth', () => ({ getSessionUser: vi.fn() }));

import { GET } from '../routes/api/attachments/[id]';
import { POST } from '../routes/api/pages/[id]/attachments';
import { DELETE } from '../routes/api/pages/[id]/permanent';
import { POST as undeletePOST } from '../routes/api/pages/[id]/undelete';
import {
  getAttachment,
  insertAttachment,
  PAGE_ATTACHMENT_QUOTA_BYTES,
  type AttachmentRecord,
} from '../src/server/attachments';
import { getSessionUser } from '../src/server/auth';
import { createPage, softDeletePage, upsertUser } from '../src/server/db';
import { sqliteD1 } from './helpers/d1';
import { fakeR2 } from './helpers/r2';

const encoder = new TextEncoder();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let harness: ReturnType<typeof sqliteD1>;
let storage: ReturnType<typeof fakeR2>;
let pageId: string;

beforeEach(async () => {
  vi.clearAllMocks();
  harness = sqliteD1();
  storage = fakeR2();
  const user = await upsertUser(harness.db, {
    issuer: 'https://auth.test',
    subject: 'subject-1',
    username: 'tester',
    displayName: 'Tester',
  });
  vi.mocked(getSessionUser).mockResolvedValue(user);
  pageId = (await createPage(harness.db, 'guide', user.id)).id;
});

function env() {
  return {
    DB: harness.db,
    ATTACHMENTS: storage.bucket,
    PUBLIC_ORIGIN: 'http://127.0.0.1:9876',
  };
}

function bodyStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function uploadContext(
  options: {
    body?: Uint8Array;
    filename?: string;
    origin?: string;
    page?: string;
    contentLength?: string;
  } = {},
): CloudContext {
  const bytes = options.body ?? encoder.encode('hello');
  const target = options.page ?? pageId;
  return {
    env: env(),
    req: {
      url: `http://127.0.0.1:9876/api/pages/${target}/attachments`,
      header: (name: string) => {
        if (name === 'origin') return options.origin;
        if (name === 'content-length') return options.contentLength ?? String(bytes.byteLength);
        if (name === 'x-zeee-filename') return options.filename;
        return undefined;
      },
      param: (name: string) => (name === 'id' ? target : undefined),
      raw: { body: bodyStream(bytes) },
    },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as unknown as CloudContext;
}

function serveContext(
  id: string,
  options: { headers?: Record<string, string>; query?: string } = {},
): CloudContext {
  return {
    env: env(),
    req: {
      url: `http://127.0.0.1:9876/api/attachments/${id}${options.query ?? ''}`,
      header: (name: string) => options.headers?.[name.toLowerCase()],
      param: (name: string) => (name === 'id' ? id : undefined),
    },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as unknown as CloudContext;
}

function permanentContext(id: string, origin?: string): CloudContext {
  return {
    env: env(),
    req: {
      url: `http://127.0.0.1:9876/api/pages/${id}/permanent`,
      header: (name: string) => (name === 'origin' ? origin : undefined),
      param: (name: string) => (name === 'id' ? id : undefined),
    },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as unknown as CloudContext;
}

function undeleteContext(id: string, origin?: string): CloudContext {
  return {
    env: env(),
    req: {
      url: `http://127.0.0.1:9876/api/pages/${id}/undelete`,
      header: (name: string) => (name === 'origin' ? origin : undefined),
      param: (name: string) => (name === 'id' ? id : undefined),
    },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  } as unknown as CloudContext;
}

function attachmentRecord(id: string, overrides: Partial<AttachmentRecord> = {}): AttachmentRecord {
  return {
    id,
    pageId,
    objectKey: `pages/${pageId}/${id}`,
    filename: 'a.txt',
    kind: 'text',
    contentType: 'text/plain',
    byteSize: 10,
    sha256: 'abc',
    createdBy: null,
    createdAt: 0,
    ...overrides,
  };
}

async function upload(bytes: Uint8Array, filename = 'file.bin'): Promise<string> {
  const response = (await POST(
    uploadContext({ body: bytes, filename: encodeURIComponent(filename) }),
  )) as Response;
  expect(response.status, await response.clone().text()).toBe(201);
  const data = (await response.json()) as { attachment: { id: string } };
  return data.attachment.id;
}

describe('POST /api/pages/:id/attachments', () => {
  it('requires a session and a same-origin request', async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);
    expect(((await POST(uploadContext())) as Response).status).toBe(401);
    expect(((await POST(uploadContext({ origin: 'https://evil.test' }))) as Response).status).toBe(
      403,
    );
  });

  it('returns 404 for an unknown page', async () => {
    const response = (await POST(uploadContext({ page: 'missing' }))) as Response;
    expect(response.status).toBe(404);
  });

  it('rejects a declared length over the absolute limit', async () => {
    const response = (await POST(uploadContext({ contentLength: '999999999' }))) as Response;
    expect(response.status).toBe(413);
  });

  it('stores bytes in R2 and metadata in D1', async () => {
    const id = await upload(PNG, 'スクショ.png');
    const attachment = await getAttachment(harness.db, id);
    expect(attachment?.kind).toBe('image');
    expect(attachment?.contentType).toBe('image/png');
    expect(attachment?.filename).toBe('スクショ.png');
    expect(attachment?.byteSize).toBe(PNG.byteLength);
    expect(attachment?.objectKey).toBe(`pages/${pageId}/${id}`);
    expect(storage.objects.has(`pages/${pageId}/${id}`)).toBe(true);
  });

  it('sanitizes the client filename', async () => {
    const id = await upload(encoder.encode('plain text'), '/../evil".txt');
    expect((await getAttachment(harness.db, id))?.filename).toBe('_.._evil_.txt');
  });
});

describe('GET /api/attachments/:id', () => {
  it('requires a session and an existing attachment', async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);
    expect(((await GET(serveContext('missing'))) as Response).status).toBe(401);
    expect(((await GET(serveContext('missing'))) as Response).status).toBe(404);
  });

  it('serves images inline with a private no-cache validator', async () => {
    const id = await upload(PNG, 'a.png');
    const response = (await GET(serveContext(id))) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-disposition')).toContain('inline');
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
  });

  it('never serves HTML as a document', async () => {
    const html = encoder.encode('<!DOCTYPE html><script>alert(1)</script>');
    const id = await upload(html, 'x.html');
    const response = (await GET(serveContext(id))) as Response;
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
  });

  it('serves SVG as an image with a sandbox CSP', async () => {
    const id = await upload(encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'x.svg');
    const response = (await GET(serveContext(id))) as Response;
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
  });

  it('answers conditional requests with 304', async () => {
    const id = await upload(PNG, 'a.png');
    const first = (await GET(serveContext(id))) as Response;
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const second = (await GET(
      serveContext(id, { headers: { 'if-none-match': etag as string } }),
    )) as Response;
    expect(second.status).toBe(304);
  });

  it('serves a byte range for PDFs', async () => {
    const pdf = encoder.encode('%PDF-1.7\n0123456789');
    const id = await upload(pdf, 'a.pdf');
    const response = (await GET(serveContext(id, { headers: { range: 'bytes=0-3' } }))) as Response;
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-3/${pdf.byteLength}`);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf.slice(0, 4));
  });

  it('returns 416 for an unsatisfiable range', async () => {
    const id = await upload(PNG, 'a.png');
    const response = (await GET(
      serveContext(id, { headers: { range: 'bytes=999-1000' } }),
    )) as Response;
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${PNG.byteLength}`);
  });

  it('forces a download with ?download=1', async () => {
    const id = await upload(PNG, 'a.png');
    const response = (await GET(serveContext(id, { query: '?download=1' }))) as Response;
    expect(response.headers.get('content-disposition')).toContain('attachment');
  });
});

describe('DELETE /api/pages/:id/permanent', () => {
  it('removes R2 objects before deleting the page', async () => {
    const id = await upload(PNG, 'a.png');
    await softDeletePage(harness.db, pageId);

    const result = await DELETE(permanentContext(pageId));
    expect(result).toEqual({ ok: true });
    expect(storage.objects.has(`pages/${pageId}/${id}`)).toBe(false);
    expect(await getAttachment(harness.db, id)).toBeNull();
  });

  it('keeps the page when R2 cleanup fails, and converges on retry', async () => {
    const id = await upload(PNG, 'a.png');
    await softDeletePage(harness.db, pageId);
    storage.state.failDelete = true;

    const failed = (await DELETE(permanentContext(pageId))) as Response;
    expect(failed.status).toBe(503);
    expect(await getAttachment(harness.db, id)).not.toBeNull();

    storage.state.failDelete = false;
    expect(await DELETE(permanentContext(pageId))).toEqual({ ok: true });
    expect(storage.objects.has(`pages/${pageId}/${id}`)).toBe(false);
  });

  it('refuses restore after a partial cleanup and finishes on retry', async () => {
    const first = await upload(PNG, 'a.png');
    const second = await upload(PNG, 'b.png');
    await softDeletePage(harness.db, pageId);
    // First R2 delete succeeds, the second fails: the page is left partially
    // cleaned up but still in the trash with a purge marker.
    storage.state.failDeleteFrom = 2;

    const failed = (await DELETE(permanentContext(pageId))) as Response;
    expect(failed.status).toBe(503);
    expect(storage.objects.size).toBe(1);

    const restore = (await undeletePOST(undeleteContext(pageId))) as Response;
    expect(restore.status).toBe(409);
    expect(await restore.json()).toEqual({ error: 'PAGE_PURGE_IN_PROGRESS' });
    expect(await getAttachment(harness.db, first)).not.toBeNull();
    expect(await getAttachment(harness.db, second)).not.toBeNull();

    storage.state.failDeleteFrom = null;
    expect(await DELETE(permanentContext(pageId))).toEqual({ ok: true });
    expect(storage.objects.size).toBe(0);
    expect(await getAttachment(harness.db, first)).toBeNull();
    expect(await getAttachment(harness.db, second)).toBeNull();
  });

  it('does not delete attachments of an active page', async () => {
    const id = await upload(PNG, 'a.png');
    const response = (await DELETE(permanentContext(pageId))) as Response;
    expect(response.status).toBe(404);
    expect(storage.objects.has(`pages/${pageId}/${id}`)).toBe(true);
  });

  it('still allows a normal restore before any purge starts', async () => {
    await upload(PNG, 'a.png');
    await softDeletePage(harness.db, pageId);

    expect(await undeletePOST(undeleteContext(pageId))).toEqual({ ok: true });
    const restoreAgain = (await undeletePOST(undeleteContext(pageId))) as Response;
    expect(restoreAgain.status).toBe(404);
  });
});

describe('insertAttachment', () => {
  it('rejects an attachment when the page query would exceed the quota', async () => {
    expect(
      await insertAttachment(
        harness.db,
        attachmentRecord('exact', { byteSize: PAGE_ATTACHMENT_QUOTA_BYTES }),
      ),
    ).toBe(true);
    expect(await insertAttachment(harness.db, attachmentRecord('over', { byteSize: 1 }))).toBe(
      false,
    );
    expect(await getAttachment(harness.db, 'over')).toBeNull();
  });

  it('rejects an attachment for a trashed page or a missing page', async () => {
    await softDeletePage(harness.db, pageId);
    expect(await insertAttachment(harness.db, attachmentRecord('trashed'))).toBe(false);
    expect(await getAttachment(harness.db, 'trashed')).toBeNull();

    expect(
      await insertAttachment(
        harness.db,
        attachmentRecord('missing', { pageId: 'no-such-page', objectKey: 'pages/no-such-page/x' }),
      ),
    ).toBe(false);
  });
});
