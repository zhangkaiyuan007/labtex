// Test harness of the channel module: a real core (SQLite, HTTP, SSE, the real channel routes) with fakes
// for the modules WP2 depends on (§11 WP2: PresenceService, HistoryService.ensureSnapshot,
// CommentService.createFromMessage). Not a test file itself; the *.test.ts files of this directory use it.

import type * as T from '@labtex/shared';
import type { CommentService, Deps } from '../contracts.ts';
import { FakeCollabAdmin, FakeDocService, FakeHistory, FakePresence } from '../testing/fakes.ts';
import { startTestServer, type StartTestServerOptions, type TestServer, type TestUser } from '../testing/server.ts';

/**
 * What WP8's createFromMessage does (§11 WP8): a thread with the quote's anchor, the message moved into it,
 * origin_message_id set. Bound to the server's Deps once it is up.
 */
export class MovingComments implements CommentService {
  deps: Deps | null = null;
  readonly calls: Array<{ messageId: number; by: number }> = [];

  list(): T.CommentThread[] {
    return [];
  }

  reply(): { message: T.Message; ignoredMentions: number[] } {
    throw new Error('MovingComments: reply is not needed by WP2');
  }

  patch(): T.CommentThread {
    throw new Error('MovingComments: patch is not needed by WP2');
  }

  createFromMessage(messageId: number, by: number): T.CommentThread {
    this.calls.push({ messageId, by });
    const { db, messages } = this.deps!;
    const m = messages.get(messageId)!;
    const a = m.anchor!;
    const now = Date.now();
    const { lastInsertRowid: threadId } = db.run(
      `INSERT INTO comment_threads(project_id, file_id, anchor_from, anchor_to, quoted_text, line_hint, path_hint, created_by,
                                   created_at, origin_message_id, last_message_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.projectId, a.fileId, Buffer.from(a.from, 'base64'), Buffer.from(a.to, 'base64'), a.quotedText, Math.max(1, a.lineHint),
      a.pathHint, by, now, messageId, now);
    const moved = messages.moveToThread(messageId, threadId);
    return {
      id: threadId, projectId: a.projectId, fileId: a.fileId, from: a.from, to: a.to, quotedText: a.quotedText, lineHint: a.lineHint,
      pathHint: a.pathHint, detachedAt: null, snapshotSha: null, createdBy: by, createdAt: now, resolvedAt: null, resolvedBy: null,
      promotedMessageId: null, originMessageId: messageId, messages: [moved],
    };
  }
}

export interface ChannelHarness {
  s: TestServer;
  presence: FakePresence;
  history: FakeHistory;
  collab: FakeCollabAdmin;
  comments: MovingComments;
}

export async function startChannelServer(opts: StartTestServerOptions = {}): Promise<ChannelHarness> {
  let deps: Deps | undefined;
  const presence = new FakePresence({ deps: () => deps! });
  const history = new FakeHistory();
  const collab = new FakeCollabAdmin();
  const comments = new MovingComments();
  const s = await startTestServer({
    ...opts,
    overrides: { collab: { docs: new FakeDocService(), presence, collab }, history, comments, ...opts.overrides },
  });
  comments.deps = s.deps;
  deps = s.deps;
  return { s, presence, history, collab, comments };
}

let nonce = 0;
/** A fresh clientNonce. */
export const n = () => `nonce-${++nonce}-${Math.random().toString(36).slice(2, 8)}`;

/** Posts a text message as `u`. */
export function say(u: TestUser, topicId: number, body: string, extra: Partial<T.PostMessage> = {}): Promise<T.Message> {
  return u.api('POST /api/topics/:topicId/messages', { topicId }, { body, clientNonce: n(), ...extra }).then(r => r.message);
}

/** A quote anchor on `fileId` of `projectId` (base64 positions need not resolve on the server). */
export function quoteOf(projectId: number, fileId: number, text = 'We run each configuration'): T.AnchorInput & { projectId: number } {
  return {
    projectId, fileId, pathHint: 'main.tex', lineHint: 3, lineEnd: 3, from: 'AQID', to: 'BAUG', quotedText: text,
    section: { number: '3.2', title: 'Setup' },
  };
}

/** A presence entry as WP3 would aggregate it. */
export function presenceUser(u: { id: number; displayName: string; colorIndex: T.ColorIndex }, p: Partial<T.PresenceUser> = {}): T.PresenceUser {
  return {
    userId: u.id, name: u.displayName, colorIndex: u.colorIndex, fileId: null, filePath: 'main.tex',
    section: { number: '3.2', title: 'Setup', level: 2 }, line: 10, mode: 'editing', pdfOpen: false, following: null, tabs: 1,
    lastInputAt: Date.now(), ...p,
  };
}
