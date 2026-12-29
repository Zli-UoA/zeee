import { describe, expect, it } from 'vite-plus/test';
import {
  attachmentHeaders,
  contentDisposition,
  parseByteRange,
  sanitizeFilename,
  sniffAttachment,
  type AttachmentRecord,
} from '../src/server/attachments';
import {
  attachmentMarkdown,
  escapeMarkdownText,
  type UploadedAttachment,
} from '../src/client/attachments';

const encoder = new TextEncoder();

function text(value: string): Uint8Array {
  return encoder.encode(value);
}

function concat(...parts: Array<Uint8Array | number[]>): Uint8Array {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : new Uint8Array(part)));
  const bytes = new Uint8Array(arrays.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of arrays) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

describe('sniffAttachment', () => {
  it('detects the raster image formats by magic bytes', () => {
    expect(sniffAttachment(concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0]))).toEqual({
      kind: 'image',
      contentType: 'image/png',
    });
    expect(sniffAttachment(concat([0xff, 0xd8, 0xff, 0xe0], [0]))).toEqual({
      kind: 'image',
      contentType: 'image/jpeg',
    });
    expect(sniffAttachment(text('GIF89a....'))).toEqual({
      kind: 'image',
      contentType: 'image/gif',
    });
    expect(sniffAttachment(concat(text('RIFF'), [0, 0, 0, 0], text('WEBP')))).toEqual({
      kind: 'image',
      contentType: 'image/webp',
    });
    expect(sniffAttachment(concat([0, 0, 0, 0x1c], text('ftypavif'), [0]))).toEqual({
      kind: 'image',
      contentType: 'image/avif',
    });
  });

  it('detects PDF even with binary junk before the header', () => {
    expect(sniffAttachment(concat([0x00, 0x01], text('%PDF-1.7\nrest')))).toEqual({
      kind: 'pdf',
      contentType: 'application/pdf',
    });
    expect(sniffAttachment(text('%PDF-1.7\n'))).toEqual({
      kind: 'pdf',
      contentType: 'application/pdf',
    });
    expect(sniffAttachment(text('\n%PDF-1.7'))).toEqual({
      kind: 'pdf',
      contentType: 'application/pdf',
    });
  });

  it('does not treat plain text that mentions %PDF- as a PDF', () => {
    expect(sniffAttachment(text('# メモ\n\nPDF のヘッダーは `%PDF-1.7`。'))).toEqual({
      kind: 'text',
      contentType: 'text/plain',
    });
  });

  it('separates SVG, HTML and plain text', () => {
    expect(sniffAttachment(text('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toEqual({
      kind: 'svg',
      contentType: 'image/svg+xml',
    });
    expect(
      sniffAttachment(text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toEqual({ kind: 'svg', contentType: 'image/svg+xml' });
    expect(
      sniffAttachment(
        text(
          '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: Adobe Illustrator -->\n<svg xmlns="http://www.w3.org/2000/svg"/>',
        ),
      ),
    ).toEqual({ kind: 'svg', contentType: 'image/svg+xml' });
    expect(
      sniffAttachment(text('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">\n<svg/>')),
    ).toEqual({ kind: 'svg', contentType: 'image/svg+xml' });
    expect(sniffAttachment(text('<!DOCTYPE html><html><body><svg/></body></html>'))).toEqual({
      kind: 'html',
      contentType: 'text/html',
    });
    expect(sniffAttachment(text('# heading\n\nplain markdown'))).toEqual({
      kind: 'text',
      contentType: 'text/plain',
    });
  });

  it('treats unknown markup and binary as downloads', () => {
    expect(sniffAttachment(text('<rss version="2.0"></rss>'))).toEqual({
      kind: 'html',
      contentType: 'application/xml',
    });
    expect(sniffAttachment(new Uint8Array([0, 1, 2, 3]))).toEqual({
      kind: 'file',
      contentType: 'application/octet-stream',
    });
  });

  it('ignores a misleading filename or declared type (bytes only)', () => {
    // A text file that claims to be HTML is still just text when it has no markup.
    expect(sniffAttachment(text('hello <b>world</b>')).kind).toBe('text');
  });
});

describe('sanitizeFilename', () => {
  it('removes header-unsafe characters and keeps Unicode names', () => {
    expect(sanitizeFilename('a/b\\c"d\r\ne.txt')).toBe('a_b_c_d e.txt');
    expect(sanitizeFilename('設計 資料.pdf')).toBe('設計 資料.pdf');
  });

  it('falls back and truncates', () => {
    expect(sanitizeFilename('')).toBe('file');
    expect(sanitizeFilename(null)).toBe('file');
    expect(Array.from(sanitizeFilename('あ'.repeat(300))).length).toBe(200);
  });
});

describe('contentDisposition', () => {
  it('provides an ASCII fallback and RFC 5987 name', () => {
    const value = contentDisposition('inline', '設計 資料.pdf');
    expect(value.startsWith('inline; filename="__ __.pdf"; filename*=UTF-8\'\'')).toBe(true);
    expect(value).toContain(encodeURIComponent('設計 資料.pdf'));
  });

  it('escapes quotes in the fallback', () => {
    expect(contentDisposition('attachment', 'a"b.txt')).toContain('filename="a_b.txt"');
  });
});

const attachment: AttachmentRecord = {
  id: 'att-1',
  pageId: 'page-1',
  objectKey: 'pages/page-1/att-1',
  filename: 'file.txt',
  kind: 'text',
  contentType: 'text/plain',
  byteSize: 10,
  sha256: 'abc',
  createdBy: 'user-1',
  createdAt: 0,
};

describe('attachmentHeaders', () => {
  it('serves images inline and HTML as a plain-text download', () => {
    const image = attachmentHeaders({ ...attachment, kind: 'image', contentType: 'image/png' });
    expect(image.get('Content-Type')).toBe('image/png');
    expect(image.get('Content-Disposition')).toContain('inline');
    expect(image.get('X-Content-Type-Options')).toBe('nosniff');
    expect(image.get('Cache-Control')).toBe('private, no-cache');

    const html = attachmentHeaders({ ...attachment, kind: 'html', contentType: 'text/html' });
    expect(html.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(html.get('Content-Disposition')).toContain('attachment');
    expect(html.get('Content-Security-Policy')).toContain('sandbox');
  });

  it('adds a sandbox CSP for SVG and honors download=1', () => {
    const svg = attachmentHeaders({ ...attachment, kind: 'svg' });
    expect(svg.get('Content-Type')).toBe('image/svg+xml');
    expect(svg.get('Content-Security-Policy')).toContain('sandbox');

    const download = attachmentHeaders({ ...attachment, kind: 'image' }, { download: true });
    expect(download.get('Content-Disposition')).toContain('attachment');
  });

  it('lets download=1 win over preview=1 for HTML', () => {
    const html = attachmentHeaders(
      { ...attachment, kind: 'html', contentType: 'text/html' },
      { download: true, preview: true },
    );
    expect(html.get('Content-Disposition')).toContain('attachment');
    const preview = attachmentHeaders(
      { ...attachment, kind: 'html', contentType: 'text/html' },
      { preview: true },
    );
    expect(preview.get('Content-Disposition')).toContain('inline');
    expect(preview.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });
});

describe('parseByteRange', () => {
  it('parses single ranges', () => {
    expect(parseByteRange(undefined, 100)).toBeNull();
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ offset: 0, length: 10, start: 0, end: 9 });
    expect(parseByteRange('bytes=10-', 100)).toEqual({
      offset: 10,
      length: 90,
      start: 10,
      end: 99,
    });
    expect(parseByteRange('bytes=-10', 100)).toEqual({
      offset: 90,
      length: 10,
      start: 90,
      end: 99,
    });
    expect(parseByteRange('bytes=0-999', 100)).toEqual({
      offset: 0,
      length: 100,
      start: 0,
      end: 99,
    });
  });

  it('rejects unsatisfiable and multi ranges', () => {
    expect(parseByteRange('bytes=200-300', 100)).toBe('invalid');
    expect(parseByteRange('bytes=0-1,5-6', 100)).toBe('invalid');
    expect(parseByteRange('bytes=-', 100)).toBe('invalid');
    expect(parseByteRange('items=0-1', 100)).toBe('invalid');
  });
});

const uploaded: UploadedAttachment = {
  id: 'att-1',
  url: '/api/attachments/att-1',
  kind: 'image',
  contentType: 'image/png',
  byteSize: 3,
  filename: 'screenshot.png',
};

describe('attachmentMarkdown', () => {
  it('embeds images and links other files', () => {
    expect(attachmentMarkdown(uploaded)).toBe('![screenshot](/api/attachments/att-1)');
    expect(attachmentMarkdown({ ...uploaded, kind: 'pdf', filename: '設計.pdf' })).toBe(
      '[設計.pdf](/api/attachments/att-1)',
    );
    expect(attachmentMarkdown({ ...uploaded, kind: 'svg', filename: 'icon.svg' })).toBe(
      '![icon](/api/attachments/att-1)',
    );
  });

  it('escapes markdown control characters', () => {
    expect(escapeMarkdownText('a[b]\\c\nd')).toBe('a\\[b\\]\\\\c d');
  });
});
