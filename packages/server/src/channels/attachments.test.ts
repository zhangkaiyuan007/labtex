// Attachments (ARCH §4.4 #44, #45, #96; §11 WP2 acceptance: 24 h GC of unbound uploads, Content-Disposition
// with quotes and Chinese, control characters in names → 422).

import { HttpError } from '@labtex/shared';
import type * as T from '@labtex/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { TestServer, TestUser } from '../testing/server.ts';
import { cleanFilename, gcUnboundAttachments, sniffImage } from './attachments.ts';
import { say, startChannelServer } from './test-helpers.ts';

let s: TestServer;
let alice: TestUser;
let bob: TestUser;
let channel: T.Channel;

beforeEach(async () => {
  ({ s } = await startChannelServer());
  alice = await s.createUser();
  bob = await s.createUser();
  channel = await s.createChannel(alice);
  s.addChannelMember(channel.id, bob);
});

afterEach(async () => {
  await s.close();
});

/** A real 3×2 PNG header (IHDR only is enough for sniffing). */
function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

async function upload(u: TestUser, name: string, bytes: Uint8Array, type = ''): Promise<T.Attachment> {
  const form = new FormData();
  form.set('file', new File([bytes.slice()], name, { type }));
  return (await u.api('POST /api/attachments', {}, form)).attachment;
}

describe('upload and send', () => {
  test('an image upload is sniffed, sized, bound on send, and downloadable by readers', async () => {
    const a = await upload(alice, 'shot.png', png(3, 2), 'image/png');
    expect(a).toMatchObject({ filename: 'shot.png', mime: 'image/png', width: 3, height: 2, size: 33 });
    expect(a.url).toBe(`/api/attachments/${a.id}/shot.png`);

    // Before it is sent only the uploader can fetch it.
    expect((await bob.fetch(a.url)).status).toBe(404);
    expect((await alice.fetch(a.url)).status).toBe(200);

    const m = await say(alice, channel.generalTopicId, '', { attachmentIds: [a.id] });
    expect(m.attachments).toEqual([a]);
    const res = await bob.fetch(a.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png(3, 2));
    const range = await bob.fetch(a.url, { headers: { Range: 'bytes=0-3' } });
    expect(range.status).toBe(206);

    // Someone else's attachment cannot be attached; a sent one cannot be sent twice.
    const err = await say(bob, channel.generalTopicId, 'x', { attachmentIds: [a.id] }).catch(e => e as HttpError);
    expect((err as HttpError).code).toBe('invalid');

    const outsider = await s.createUser();
    const priv = await s.createChannel(alice, { visibility: 'private' });
    const b = await upload(alice, 'p.png', png(1, 1));
    await say(alice, priv.generalTopicId, '', { attachmentIds: [b.id] });
    expect((await outsider.fetch(b.url)).status).toBe(404);
    expect((await s.createUser().then(u => u.fetch(`/api/attachments/abc/x`))).status).toBe(404);
  });

  test('Content-Disposition with quotes and Chinese; non-images are attachments with a sandbox CSP', async () => {
    const name = '报告 "终稿" v2.html';
    const a = await upload(alice, name, new TextEncoder().encode('<script>alert(1)</script>'), 'text/html');
    expect(a.mime).toBe('text/html');
    await say(alice, channel.generalTopicId, '', { attachmentIds: [a.id] });
    const res = await bob.fetch(a.url);
    expect(res.status).toBe(200);
    const cd = res.headers.get('content-disposition')!;
    expect(cd).toBe(`attachment; filename="__ ____ v2.html"; filename*=UTF-8''${encodeURIComponent(name)}`);
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
  });

  test('a fake image is not served as an image', async () => {
    const a = await upload(alice, 'evil.png', new TextEncoder().encode('<svg onload=alert(1)>'), 'image/png');
    expect(a.mime).toBe('application/octet-stream');
    expect(a.width).toBeNull();
  });

  test('control characters in the name → 422; a path keeps only its last segment; size limit → 413', async () => {
    for (const bad of ['a\nb.png', 'a\rb', 'nul\u0000.txt', 'tab\t.txt']) {
      const err = await upload(alice, bad, png(1, 1)).catch(e => e as HttpError);
      expect((err as HttpError).code).toBe('invalid');
    }
    expect((await upload(alice, 'figs/plot.png', png(1, 1))).filename).toBe('plot.png');
    s.deps.settings.patch({ limits: { maxUploadMb: 1 } }, 0);
    const err = await upload(alice, 'big.bin', new Uint8Array(1024 * 1024 + 10)).catch(e => e as HttpError);
    expect((err as HttpError).code).toBe('too_large');
  });

  test('unbound uploads older than 24 h are collected; bound ones stay', async () => {
    const old = await upload(alice, 'old.png', png(1, 1));
    const kept = await upload(alice, 'kept.png', png(2, 2));
    await say(alice, channel.generalTopicId, '', { attachmentIds: [kept.id] });
    const dayAgo = Date.now() - 25 * 3_600_000;
    s.deps.db.run(`UPDATE message_attachments SET created_at = ? WHERE id IN (?, ?)`, dayAgo, old.id, kept.id);
    const fresh = await upload(alice, 'fresh.png', png(3, 3));   // an upload runs the GC too
    const ids = s.deps.db.all<{ id: number }>(`SELECT id FROM message_attachments ORDER BY id`).map(r => r.id);
    expect(ids).toEqual([kept.id, fresh.id]);
    expect(gcUnboundAttachments(s.deps, Date.now() + 25 * 3_600_000)).toBe(1);
  });

  test('#96 lists the channel\'s sent files, newest first, with a cursor', async () => {
    const a = await upload(alice, 'a.pdf', new TextEncoder().encode('%PDF-1.4'), 'application/pdf');
    const b = await upload(alice, 'b.png', png(1, 1));
    const m = await say(alice, channel.generalTopicId, '', { attachmentIds: [a.id, b.id] });
    const { items } = await bob.api('GET /api/channels/:channelId/attachments', { channelId: channel.id }, {});
    expect(items.map(i => i.attachment.id)).toEqual([b.id, a.id]);
    expect(items[0]).toMatchObject({ messageId: m.id, topicId: channel.generalTopicId, authorId: alice.id });
    const next = await bob.api('GET /api/channels/:channelId/attachments', { channelId: channel.id }, { before: b.id });
    expect(next.items.map(i => i.attachment.id)).toEqual([a.id]);
  });
});

describe('sniffing and names', () => {
  test('PNG, GIF, JPEG and WebP headers', () => {
    expect(sniffImage(png(640, 480))).toEqual({ mime: 'image/png', width: 640, height: 480 });
    const gif = new Uint8Array([...new TextEncoder().encode('GIF89a'), 10, 0, 20, 0]);
    expect(sniffImage(gif)).toEqual({ mime: 'image/gif', width: 10, height: 20 });
    // SOI, APP0 (length 16), SOF0 with height 0x0102, width 0x0304
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...new Array(14).fill(0), 0xff, 0xc0, 0, 17, 8, 1, 2, 3, 4, 3, 0, 0, 0]);
    expect(sniffImage(jpeg)).toEqual({ mime: 'image/jpeg', width: 0x0304, height: 0x0102 });
    const vp8x = new Uint8Array(30);
    vp8x.set(new TextEncoder().encode('RIFF'), 0);
    vp8x.set(new TextEncoder().encode('WEBPVP8X'), 8);
    vp8x.set([99, 0, 0, 49, 0, 0], 24);   // width-1 = 99, height-1 = 49
    expect(sniffImage(vp8x)).toEqual({ mime: 'image/webp', width: 100, height: 50 });
    expect(sniffImage(new TextEncoder().encode('hello world, not an image'))).toBeNull();
  });

  test('cleanFilename', () => {
    expect(cleanFilename('a\\b\\c.txt')).toBe('c.txt');
    expect(() => cleanFilename('x\u2028y')).toThrow(HttpError);
    expect(() => cleanFilename('photo\u202Egpj.exe')).toThrow(HttpError);   // shows as "photoexe.jpg"
    expect(() => cleanFilename('a\u2066b.pdf')).toThrow(HttpError);
    expect(() => cleanFilename('\uFEFFnotes.txt')).toThrow(HttpError);
    expect(cleanFilename('می\u200Cخواهم.pdf')).toBe('می\u200Cخواهم.pdf');   // ZWNJ is part of the script
    expect(cleanFilename('👩\u200D🔬.png')).toBe('👩\u200D🔬.png');
    expect(() => cleanFilename('dir/')).toThrow(HttpError);
    expect(() => cleanFilename('x'.repeat(256))).toThrow(HttpError);
    expect(cleanFilename('图 1.png')).toBe('图 1.png');
  });
});
