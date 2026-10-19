// Message attachments (ARCH §4.4 #44, #45, #96; §3.4 GC step 2).
//
// Upload (#44) stores the bytes as a durable blob and an unbound message_attachments row; POST …/messages
// binds it (MessageRepo.insert checks it is the sender's own and still unbound). The MIME type of images
// comes from the bytes, not the browser: a file whose header is not PNG / JPEG / GIF / WebP is never served
// as an image, so a renamed HTML file cannot be rendered inline (§4.1 user content). Image dimensions come
// from the header too, so the client can reserve the thumbnail's box before it loads.
//
// Unbound rows older than 24 h are deleted (GC). WP3's daily projects/gc.ts does the same as step 2 of §3.4;
// here it also runs opportunistically on every upload, so abandoned drafts never pile up between GC runs.

import { BINARY, CHANNEL_ATTACHMENTS_MAX, HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import type { App } from '../http/app.ts';
import { sendFile } from '../http/range.ts';

export const UNBOUND_ATTACHMENT_TTL_MS = 24 * 3_600_000;
const MIB = 1024 * 1024;
const FILENAME_MAX = 255;

// ---------------------------------------------------------------------------------------------------
// Sniffing
// ---------------------------------------------------------------------------------------------------

export interface ImageInfo { mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; width: number | null; height: number | null }

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** The image type and size from the first bytes, or null when the bytes are not one of the four types. */
export function sniffImage(b: Uint8Array): ImageInfo | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && ascii(b, 12, 4) === 'IHDR') {
    return { mime: 'image/png', width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b.length >= 10 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) {
    return { mime: 'image/gif', width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (b.length >= 16 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    return { mime: 'image/webp', ...webpSize(b) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { mime: 'image/jpeg', ...jpegSize(b) };
  }
  return null;
}

function webpSize(b: Uint8Array): { width: number | null; height: number | null } {
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8X' && b.length >= 30) return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  if (chunk === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return { width: null, height: null };
}

/** Walks the JPEG markers to the first start-of-frame (SOF0–SOF15 except DHT, JPG and DAC). */
function jpegSize(b: Uint8Array): { width: number | null; height: number | null } {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return { width: null, height: null };
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++;                                   // fill byte
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;                                // markers without a length
      continue;
    }
    const len = u16be(b, i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: u16be(b, i + 7), height: u16be(b, i + 5) };
    }
    if (len < 2) break;
    i += 2 + len;
  }
  return { width: null, height: null };
}

// The character classes shared/paths.ts refuses in project paths (§3.4): controls, line separators and
// the invisible format characters (\p{Cf}). The bidi overrides among them would let 'photo\u202Egpj.exe'
// show as 'photoexe.jpg' in the bubble and the files tab while it downloads as an .exe. ZWNJ / ZWJ stay
// allowed (Persian, Indic scripts, emoji sequences).
const CONTROL_RE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * Checks an uploaded file name (§4.1: control characters, CR, LF, NUL → 422; format characters too, as
 * in paths) and keeps only its last path segment (some browsers send relative paths for dropped folders).
 */
export function cleanFilename(raw: string): string {
  if (CONTROL_RE.test(raw)) throw new HttpError('invalid', '文件名里不能有控制字符或不可见的格式字符', { field: 'file' });
  const name = raw.normalize('NFC').split(/[\\/]/).pop()!.trim();
  if (name === '' || name === '.' || name === '..') throw new HttpError('invalid', '文件名不能为空', { field: 'file' });
  if (Array.from(name).length > FILENAME_MAX) throw new HttpError('invalid', `文件名不能超过 ${FILENAME_MAX} 个字符`, { field: 'file' });
  return name;
}

/** A stored MIME type: sniffed for images; the browser's claim only when it is not an image type. */
function storedMime(claimed: string, image: ImageInfo | null): string {
  if (image) return image.mime;
  const c = claimed.split(';')[0]!.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(c) || c.startsWith('image/')) {
    return c === 'image/svg+xml' ? c : 'application/octet-stream';
  }
  return c;
}

// ---------------------------------------------------------------------------------------------------
// #44 upload
// ---------------------------------------------------------------------------------------------------

export function attachmentView(r: { id: number; filename: string; mime: string; size: number; width: number | null; height: number | null }): T.Attachment {
  return { id: r.id, filename: r.filename, mime: r.mime, size: r.size, width: r.width, height: r.height, url: BINARY.attachment(r.id, r.filename) };
}

export async function uploadAttachment(deps: Deps, userId: number, form: FormData, now: number): Promise<T.Attachment> {
  const file = form.get('file');
  if (!(file instanceof File)) throw new HttpError('invalid', '缺少文件', { field: 'file' });
  const filename = cleanFilename(file.name);
  const maxMb = deps.settings.get().limits.maxUploadMb;
  if (file.size > maxMb * MIB) throw new HttpError('too_large', `上传超过 ${maxMb} MB 的上限`, { maxBytes: maxMb * MIB });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const image = sniffImage(bytes);
  const mime = storedMime(file.type, image);

  gcUnboundAttachments(deps, now);
  const { hash, size } = await deps.blobs.put(bytes, { mime, durable: true });
  const { lastInsertRowid: id } = deps.db.run(
    `INSERT INTO message_attachments(message_id, blob_hash, filename, mime, size, width, height, uploaded_by, created_at)
     VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hash, filename, mime, size, image?.width ?? null, image?.height ?? null, userId, now);
  return attachmentView({ id, filename, mime, size, width: image?.width ?? null, height: image?.height ?? null });
}

/** Deletes attachment rows that were never sent within the TTL; their blobs go with the next blob GC. */
export function gcUnboundAttachments(deps: Pick<Deps, 'db'>, now: number, ttlMs = UNBOUND_ATTACHMENT_TTL_MS): number {
  return deps.db.run(`DELETE FROM message_attachments WHERE message_id IS NULL AND created_at < ?`, now - ttlMs).changes;
}

// ---------------------------------------------------------------------------------------------------
// #45 download (binary, not in the Api table)
// ---------------------------------------------------------------------------------------------------

interface AttachmentAccessRow {
  id: number; blob_hash: string; filename: string; mime: string; uploaded_by: number; created_at: number;
  message_id: number | null; topic_id: number | null; thread_id: number | null; deleted_at: number | null; project_id: number | null;
}

/** Whether `userId` may download it: the message's readers once sent, only the uploader before. */
function canDownload(deps: Deps, userId: number, a: AttachmentAccessRow): boolean {
  if (a.message_id === null) return a.uploaded_by === userId;
  if (a.deleted_at !== null) return false;
  if (a.topic_id !== null) return deps.access.topicAccess(userId, a.topic_id).canRead;
  if (a.project_id === null) return false;
  try {
    deps.access.requireProject(userId, a.project_id, 'comment.read');
    return true;
  } catch {
    return false;
  }
}

export function mountAttachmentDownload(app: App, deps: Deps): void {
  app.on(['GET', 'HEAD'], '/api/attachments/:attachmentId/:filename', async c => {
    const session = c.get('session');
    if (!session) throw new HttpError('unauthenticated', '请先登录');
    const raw = c.req.param('attachmentId');
    const id = /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id)) throw new HttpError('not_found', '附件不存在');
    const a = deps.db.get<AttachmentAccessRow>(
      `SELECT a.id, a.blob_hash, a.filename, a.mime, a.uploaded_by, a.created_at, a.message_id,
              m.topic_id, m.thread_id, m.deleted_at, ct.project_id
         FROM message_attachments a
         LEFT JOIN messages m ON m.id = a.message_id
         LEFT JOIN comment_threads ct ON ct.id = m.thread_id
        WHERE a.id = ?`, id);
    if (!a || !canDownload(deps, session.userId, a)) throw new HttpError('not_found', '附件不存在');
    return sendFile(c.req.raw, deps.blobs.path(a.blob_hash), {
      contentType: a.mime,
      filename: a.filename,
      etag: `"att-${a.id}-${a.blob_hash.slice(0, 16)}"`,
      cacheControl: 'private, max-age=31536000, immutable',
      userContent: true,
      lastModified: new Date(a.created_at),
    });
  });
}

// ---------------------------------------------------------------------------------------------------
// #96 GET /api/channels/:channelId/attachments
// ---------------------------------------------------------------------------------------------------

export function channelAttachments(deps: Deps, channelId: number, q: { before?: number; limit?: number }) {
  const rows = deps.db.all<{
    id: number; filename: string; mime: string; size: number; width: number | null; height: number | null;
    message_id: number; topic_id: number; author_id: number | null; created_at: number;
  }>(
    `SELECT a.id, a.filename, a.mime, a.size, a.width, a.height, m.id AS message_id, m.topic_id, m.author_id, m.created_at
       FROM message_attachments a JOIN messages m ON m.id = a.message_id
      WHERE m.channel_id = ? AND m.deleted_at IS NULL AND a.id < ?
      ORDER BY a.id DESC LIMIT ?`,
    channelId, q.before ?? Number.MAX_SAFE_INTEGER, Math.min(q.limit ?? 50, CHANNEL_ATTACHMENTS_MAX));
  return {
    items: rows.map(r => ({
      attachment: attachmentView(r), messageId: r.message_id, topicId: r.topic_id, authorId: r.author_id, createdAt: r.created_at,
    })),
  };
}
