import type { Message, SystemEvent } from '@labtex/shared';
import { describe, expect, test } from 'vitest';
import { SqliteSettingsStore } from '../config/settings.ts';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { SqlAccessService } from './access.ts';
import { messageEventOptions, needsRedaction, redactMessage, redactMessagesFor } from './redact.ts';

const base: Message = {
  id: 1, container: { kind: 'topic', topicId: 1 }, authorId: 1, kind: 'text', body: 'b', anchor: null, anchorState: null, system: null,
  replyToId: null, reactions: [], mentions: [], attachments: [], promotedThreadId: null, promotedThread: null, createdAt: 0, editedAt: null,
  deleted: false, clientNonce: null,
};

const quote: Message = {
  ...base, kind: 'quote', anchorState: 'ok', promotedThreadId: 9,
  anchor: { projectId: 7, fileId: 3, pathHint: 'sec/intro.tex', lineHint: 12, lineEnd: 14, from: 'AQ==', to: 'Ag==',
            quotedText: 'secret text', section: { number: '2', title: 'Intro' }, sha: 'a'.repeat(40) },
  promotedThread: { replyCount: 2, participantIds: [1, 2], resolved: false, preview: 'secret comment' },
};

const failed: SystemEvent = {
  type: 'compile_failed', projectId: 7, state: 'failing', since: 1, until: null, buildId: 'mgq2x8a0-ab12', mainPath: 'main.tex',
  compiler: 'pdflatex', firstError: { path: 'main.tex', fileId: 3, line: 12, message: 'Undefined control sequence.' }, errors: 1,
  lastEditorId: 1, recoveredBy: null, rev: 1,
};
const card: Message = { ...base, kind: 'system', authorId: null, system: failed };

describe('redactMessage', () => {
  test('quote for a reader without project.read: text, path, section and lines go; the thread summary goes', () => {
    const r = redactMessage(quote, () => false);
    expect(r.anchor).toEqual({ ...quote.anchor, quotedText: '', pathHint: '', section: null, lineHint: 0, lineEnd: 0, redacted: true });
    expect(r.promotedThread).toBeNull();
    expect(r.body).toBe(quote.body);
    expect(quote.anchor!.quotedText).toBe('secret text');            // input untouched
  });

  test('a reader with access gets the very same object', () => {
    expect(redactMessage(quote, () => true)).toBe(quote);
    expect(redactMessage(base, () => false)).toBe(base);
  });

  test('compile_failed loses firstError and mainPath', () => {
    const r = redactMessage(card, id => id !== 7);
    expect(r.system).toEqual({ ...failed, firstError: null, mainPath: '' });
    expect(redactMessage(card, () => true)).toBe(card);
  });

  test('comments_digest loses its section titles, history_restored its file names (the count stays)', () => {
    const digest: Message = { ...base, kind: 'system', authorId: null, system: {
      type: 'comments_digest', projectId: 7, userId: 1, action: 'added', count: 3, sections: ['3.2 Ablation on the secret dataset'], threadIds: [1], rev: 1,
    } };
    const restored: Message = { ...base, kind: 'system', authorId: null, system: {
      type: 'history_restored', projectId: 7, sha: 'a'.repeat(40), paths: ['chapters/patent-draft.tex', 'main.tex'], by: 1,
    } };
    const whole: Message = { ...restored, system: { ...restored.system!, paths: null } as Message['system'] };
    const labeled: Message = { ...base, kind: 'system', authorId: null, system: { type: 'version_labeled', projectId: 7, sha: 'a'.repeat(40), label: '投稿版', by: 1 } };
    for (const m of [digest, restored, whole]) expect(needsRedaction(m)).toBe(true);
    expect(needsRedaction(labeled)).toBe(false);
    expect(redactMessage(digest, () => false).system).toMatchObject({ count: 3, sections: [] });
    expect(redactMessage(restored, () => false).system).toMatchObject({ paths: ['', ''] });
    expect(redactMessage(whole, () => false)).toBe(whole);           // "the whole paper" names no file
    for (const m of [digest, restored]) expect(redactMessage(m, () => true)).toBe(m);
  });

  test('needsRedaction', () => {
    expect(needsRedaction(base)).toBe(false);
    expect(needsRedaction(quote)).toBe(true);
    expect(needsRedaction(card)).toBe(true);
  });
});

describe('with AccessService', () => {
  test('per-recipient event redaction and list redaction use the reader’s own project role', async () => {
    const db = openDb(':memory:');
    migrate(db);
    const access = new SqlAccessService({ db, settings: new SqliteSettingsStore(db) });
    const owner = insertUser(db).id;
    const outsider = insertUser(db).id;
    const p = await insertProject(db, owner, { channelId: insertChannel(db, owner).id });
    const m: Message = { ...quote, anchor: { ...quote.anchor!, projectId: p.id } };

    expect(messageEventOptions(access, { type: 'message.created', message: base, channelId: 1 })).toEqual({});
    const ev = { type: 'message.created' as const, message: m, channelId: 1 };
    const { redact } = messageEventOptions(access, ev);
    expect(redact!(owner)).toBe(ev);
    const seen = redact!(outsider) as typeof ev;
    expect(seen.message.anchor!.redacted).toBe(true);
    expect(seen.message.anchor!.quotedText).toBe('');

    const [mine, theirs] = [redactMessagesFor(access, owner, [m])[0]!, redactMessagesFor(access, outsider, [m])[0]!];
    expect(mine).toBe(m);
    expect(theirs.anchor!.redacted).toBe(true);
  });
});
