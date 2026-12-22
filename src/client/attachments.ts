export type AttachmentKind = 'image' | 'svg' | 'pdf' | 'html' | 'text' | 'file';

export type UploadedAttachment = {
  id: string;
  url: string;
  kind: AttachmentKind;
  contentType: string;
  byteSize: number;
  filename: string;
};

export class AttachmentUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentUploadError';
  }
}

async function responseError(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch {
    // Fall through to the status-based message.
  }
  return `アップロードに失敗しました (${response.status})`;
}

export async function uploadAttachment(pageId: string, file: File): Promise<UploadedAttachment> {
  const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/attachments`, {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Zeee-Filename': encodeURIComponent(file.name || 'file'),
    },
    body: file,
  });
  if (!response.ok) throw new AttachmentUploadError(await responseError(response));

  const data = (await response.json()) as { attachment?: UploadedAttachment };
  if (!data.attachment?.url || !data.attachment.id) {
    throw new AttachmentUploadError('サーバーの応答が不正です');
  }
  return data.attachment;
}

export function attachmentMarkdown(attachment: UploadedAttachment): string {
  if (attachment.kind === 'image' || attachment.kind === 'svg') {
    return `![${escapeMarkdownText(imageAlt(attachment.filename))}](${attachment.url})`;
  }
  return `[${escapeMarkdownText(attachment.filename)}](${attachment.url})`;
}

function imageAlt(filename: string): string {
  const withoutExtension = filename.replace(/\.[^.]+$/, '');
  return withoutExtension || '画像';
}

export function escapeMarkdownText(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/([\\[\]])/g, '\\$1')
    .trim();
}
