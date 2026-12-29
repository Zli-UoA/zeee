import { ensureSchema } from './schema';

export type AttachmentKind = 'image' | 'svg' | 'pdf' | 'html' | 'text' | 'file';

export type AttachmentRecord = {
  id: string;
  pageId: string;
  objectKey: string;
  filename: string;
  kind: AttachmentKind;
  contentType: string;
  byteSize: number;
  sha256: string;
  createdBy: string | null;
  createdAt: number;
};

const MIB = 1024 * 1024;

/** Per-kind upload limits. Anything larger is rejected with 413. */
export const ATTACHMENT_LIMITS: Record<AttachmentKind, number> = {
  image: 10 * MIB,
  svg: 2 * MIB,
  pdf: 25 * MIB,
  html: 2 * MIB,
  text: 2 * MIB,
  file: 25 * MIB,
};

export const MAX_ATTACHMENT_BYTES = Math.max(...Object.values(ATTACHMENT_LIMITS));
export const PAGE_ATTACHMENT_QUOTA_BYTES = 100 * MIB;
export const MAX_FILENAME_LENGTH = 200;
export const ATTACHMENT_READ_TIMEOUT_MS = 30_000;

export function attachmentObjectKey(pageId: string, id: string): string {
  return `pages/${pageId}/${id}`;
}

export function attachmentUrl(id: string): string {
  return `/api/attachments/${encodeURIComponent(id)}`;
}

export type SniffedAttachment = { kind: AttachmentKind; contentType: string };

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let value = '';
  const limit = Math.min(end, bytes.length);
  for (let index = start; index < limit; index++) value += String.fromCharCode(bytes[index]);
  return value;
}

/**
 * Decode the start of a file as UTF-8 without ever treating binary as text.
 * A 1024-byte boundary may split a multibyte character, so retry after
 * dropping up to three trailing bytes. NUL bytes always mean binary.
 */
function decodeTextHead(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 1024);
  if (head.includes(0)) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let cut = 0; cut <= 3 && cut < head.length; cut++) {
    try {
      return decoder.decode(head.subarray(0, head.length - cut));
    } catch {
      // Try a shorter prefix.
    }
  }
  return null;
}

/**
 * Skip the prolog that may precede the root element: an XML declaration and
 * leading comments. Exported SVGs commonly include both.
 */
function stripMarkupProlog(text: string): string {
  let rest = text.replace(/^\uFEFF/, '').trimStart();
  for (;;) {
    const declaration = /^<\?xml[\s\S]*?\?>/i.exec(rest);
    if (declaration) {
      rest = rest.slice(declaration[0].length).trimStart();
      continue;
    }
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      if (end === -1) return rest;
      rest = rest.slice(end + 3).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

/**
 * Decide how an upload may be served from its bytes alone. The declared
 * filename and Content-Type are deliberately ignored: they are attacker
 * controlled, while the response policy depends on this result.
 */
export function sniffAttachment(bytes: Uint8Array): SniffedAttachment {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: 'image', contentType: 'image/png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', contentType: 'image/jpeg' };
  }
  const magic = ascii(bytes, 0, 16);
  if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) {
    return { kind: 'image', contentType: 'image/gif' };
  }
  if (magic.startsWith('RIFF') && ascii(bytes, 8, 12) === 'WEBP') {
    return { kind: 'image', contentType: 'image/webp' };
  }
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (brand === 'avif' || brand === 'avis') {
      return { kind: 'image', contentType: 'image/avif' };
    }
  }
  if (ascii(bytes, 0, 5) === '%PDF-') {
    return { kind: 'pdf', contentType: 'application/pdf' };
  }

  const text = decodeTextHead(bytes);
  if (text !== null) {
    if (text.trimStart().startsWith('%PDF-')) {
      return { kind: 'pdf', contentType: 'application/pdf' };
    }

    const markup = stripMarkupProlog(text);
    const lower = markup.toLowerCase();
    if (lower.startsWith('<svg') && (lower.length === 4 || /[\s>]/.test(lower[4]))) {
      return { kind: 'svg', contentType: 'image/svg+xml' };
    }
    if (/^<!doctype\s+svg(?:\s|>)/i.test(markup)) {
      return { kind: 'svg', contentType: 'image/svg+xml' };
    }
    if (lower.startsWith('<!doctype html') || lower.startsWith('<html')) {
      return { kind: 'html', contentType: 'text/html' };
    }
    if (/^<(!doctype|[a-z])/i.test(markup)) {
      // Unknown markup stays a download; it is never served as a document.
      return { kind: 'html', contentType: 'application/xml' };
    }
    return { kind: 'text', contentType: 'text/plain' };
  }

  // Binary uploads that are not recognized above may still be PDFs with
  // leading junk; the spec allows the header anywhere in the first 1024 bytes.
  if (ascii(bytes, 0, 1024).includes('%PDF-')) {
    return { kind: 'pdf', contentType: 'application/pdf' };
  }
  return { kind: 'file', contentType: 'application/octet-stream' };
}

export function sanitizeFilename(raw: string | null | undefined): string {
  const normalized = (raw ?? '').normalize('NFC');
  const cleaned = normalized
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/"']/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = Array.from(cleaned);
  return (characters.length ? characters : ['file']).slice(0, MAX_FILENAME_LENGTH).join('');
}

export function contentDisposition(type: 'inline' | 'attachment', filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export type AttachmentServeOptions = { download?: boolean; preview?: boolean };

/**
 * Response headers are chosen from the stored kind, never from the client's
 * Content-Type. HTML-like uploads are only ever returned as plain text, and
 * SVG gets a CSP that also protects direct navigation.
 */
export function attachmentHeaders(
  attachment: AttachmentRecord,
  options: AttachmentServeOptions = {},
): Headers {
  const headers = new Headers();
  let contentType: string;
  let disposition: 'inline' | 'attachment';

  switch (attachment.kind) {
    case 'image':
      contentType = attachment.contentType;
      disposition = options.download ? 'attachment' : 'inline';
      break;
    case 'svg':
      contentType = 'image/svg+xml';
      disposition = options.download ? 'attachment' : 'inline';
      break;
    case 'pdf':
      contentType = 'application/pdf';
      disposition = options.download ? 'attachment' : 'inline';
      break;
    case 'html':
      contentType = 'text/plain; charset=utf-8';
      // download=1 always wins, even when preview=1 is also present.
      disposition = options.preview && !options.download ? 'inline' : 'attachment';
      break;
    case 'text':
      contentType = 'text/plain; charset=utf-8';
      disposition = options.download ? 'attachment' : 'inline';
      break;
    default:
      contentType = 'application/octet-stream';
      disposition = 'attachment';
  }

  headers.set('Content-Type', contentType);
  headers.set('Content-Disposition', contentDisposition(disposition, attachment.filename));
  headers.set('ETag', `"${attachment.sha256}"`);
  // Always revalidate with the session. A long-lived immutable cache would keep
  // serving an attachment after logout or after the page is deleted.
  headers.set('Cache-Control', 'private, no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Accept-Ranges', 'bytes');
  headers.set(
    'Content-Security-Policy',
    attachment.kind === 'svg'
      ? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      : attachment.kind === 'html'
        ? "default-src 'none'; sandbox"
        : "default-src 'none'",
  );
  return headers;
}

export type ByteRange = { offset: number; length: number; start: number; end: number };

/**
 * Parse a single HTTP byte range. Multiple ranges are not supported and are
 * reported as invalid; callers answer 416 with `Content-Range: bytes * /size`.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
    if (size === 0 || start > end || start >= size) return 'invalid';
    end = Math.min(end, size - 1);
  }
  return { offset: start, length: end - start + 1, start, end };
}

type AttachmentRow = {
  id: string;
  page_id: string;
  object_key: string;
  filename: string;
  kind: AttachmentKind;
  content_type: string;
  byte_size: number;
  sha256: string;
  created_by: string | null;
  created_at: number;
};

function toAttachment(row: AttachmentRow): AttachmentRecord {
  return {
    id: row.id,
    pageId: row.page_id,
    objectKey: row.object_key,
    filename: row.filename,
    kind: row.kind,
    contentType: row.content_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * Insert the metadata only if the page is still active and the upload keeps the
 * page within its quota. The condition and the insert are one SQL statement, so
 * concurrent uploads cannot all pass a stale pre-upload check. Returns false
 * when the row was not inserted (trashed/missing page or over quota).
 */
export async function insertAttachment(
  db: D1Database,
  attachment: AttachmentRecord,
): Promise<boolean> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `INSERT INTO attachment
       (id, page_id, object_key, filename, kind, content_type, byte_size, sha256, created_by, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM page WHERE id = ? AND deleted_at IS NULL AND purge_started_at IS NULL
       )
       AND (SELECT COALESCE(SUM(byte_size), 0) FROM attachment WHERE page_id = ?) + ? <= ?`,
    )
    .bind(
      attachment.id,
      attachment.pageId,
      attachment.objectKey,
      attachment.filename,
      attachment.kind,
      attachment.contentType,
      attachment.byteSize,
      attachment.sha256,
      attachment.createdBy,
      attachment.createdAt,
      attachment.pageId,
      attachment.pageId,
      attachment.byteSize,
      PAGE_ATTACHMENT_QUOTA_BYTES,
    )
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function getAttachment(db: D1Database, id: string): Promise<AttachmentRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT id, page_id, object_key, filename, kind, content_type, byte_size, sha256, created_by, created_at
       FROM attachment WHERE id = ?`,
    )
    .bind(id)
    .first<AttachmentRow>();
  return row ? toAttachment(row) : null;
}

/** Keys of a trashed page, for R2 cleanup before the D1 cascade. */
export async function listDeletedPageAttachmentKeys(
  db: D1Database,
  pageId: string,
): Promise<string[]> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `SELECT a.object_key FROM attachment a JOIN page p ON p.id = a.page_id
       WHERE a.page_id = ? AND p.deleted_at IS NOT NULL ORDER BY a.object_key`,
    )
    .bind(pageId)
    .all<{ object_key: string }>();
  return (result.results ?? []).map((row) => row.object_key);
}

export async function pageAttachmentBytes(db: D1Database, pageId: string): Promise<number> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM attachment WHERE page_id = ?')
    .bind(pageId)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}
