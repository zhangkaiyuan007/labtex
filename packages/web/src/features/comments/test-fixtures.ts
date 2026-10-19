// Builders for the comments feature's tests (imported by *.test.ts(x) only): threads and their messages
// with sensible defaults, anchors made with the real app/anchors.ts on a FakeCollabSession document, and an
// EditorView carrying the comments extension.

import type { CommentThread, Message, ProjectDetail, ProjectRole } from '@labtex/shared';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { yCollab } from 'y-codemirror.next';
import { makeAnchor } from '../../app/anchors.ts';
import type { EditorBus, EditorExtContext, FileHandle } from '../../app/contracts.ts';
import { FakeCollabSession } from '../../app/testing/FakeCollabSession.ts';
import { stubJsonFetch } from '../../app/testing/fixtures.ts';
import { vi } from 'vitest';
import { commentsExtension } from './extension/index.ts';

export const PROJECT = 7;
export const FILE = 11;
export const OTHER_FILE = 12;
export const T0 = new Date(2026, 9, 14, 15, 5).getTime();

export function message(id: number, threadId: number, over: Partial<Message> = {}): Message {
  return {
    id, container: { kind: 'thread', threadId, projectId: PROJECT }, authorId: 1, kind: 'text', body: `comment ${id}`,
    anchor: null, anchorState: null, system: null, replyToId: null, reactions: [], mentions: [], attachments: [],
    promotedThreadId: null, promotedThread: null, createdAt: T0 + id * 60_000, editedAt: null, deleted: false, clientNonce: null,
    ...over,
  };
}

export function thread(id: number, over: Partial<CommentThread> = {}): CommentThread {
  return {
    id, projectId: PROJECT, fileId: FILE, from: 'AA==', to: 'AA==', quotedText: 'quoted', lineHint: 1, pathHint: 'main.tex',
    detachedAt: null, snapshotSha: null, createdBy: 1, createdAt: T0, resolvedAt: null, resolvedBy: null,
    promotedMessageId: null, originMessageId: null, messages: [message(id * 100, id)],
    ...over,
  };
}

/** A thread anchored on `quote` (its first occurrence) in the handle's text. */
export function threadOn(handle: FileHandle, id: number, quote: string, over: Partial<CommentThread> = {}): CommentThread {
  const at = handle.text.toString().indexOf(quote);
  if (at < 0) throw new Error(`"${quote}" is not in the text`);
  const a = makeAnchor(handle, at, at + quote.length, { pathHint: 'main.tex', section: null });
  return thread(id, { fileId: handle.fileId, from: a.from, to: a.to, quotedText: a.quotedText, lineHint: a.lineHint, ...over });
}

export function fakeBus(over: Partial<EditorBus> = {}): EditorBus {
  return {
    openFile: vi.fn(), getCursor: () => null, onCursor: () => () => {}, getView: () => null, getSelection: () => null, sectionAt: () => null,
    requestCompile: vi.fn(), showInPdf: vi.fn(), ...over,
  };
}

export interface EditorFixture {
  session: FakeCollabSession;
  handle: FileHandle;
  ctx: EditorExtContext;
  view: EditorView;
  destroy(): void;
}

/**
 * An EditorView on `text` (file FILE of a FakeCollabSession), bound to its Y.Text like WP7's editor, with
 * the comments extension for `role`. `before` runs once the file is open, before the view exists (to seed
 * the query cache with threads anchored in this document).
 */
export async function mountEditor(
  text: string,
  opts: { role?: ProjectRole; bus?: EditorBus; extension?: boolean; before?: (handle: FileHandle) => void } = {},
): Promise<EditorFixture> {
  const session = new FakeCollabSession(PROJECT, { files: { [FILE]: text } });
  const handle = await session.openFile(FILE);
  opts.before?.(handle);
  const ctx: EditorExtContext = { projectId: PROJECT, fileId: FILE, file: handle, role: opts.role ?? 'editor', bus: opts.bus ?? fakeBus(), collab: session };
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: handle.text.toString(),
      extensions: [yCollab(handle.text, null), ...(opts.extension === false ? [] : [commentsExtension(ctx)])],
    }),
  });
  return {
    session, handle, ctx, view,
    destroy() {
      view.destroy();
      parent.remove();
      session.destroy();
    },
  };
}

export function projectDetail(over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    id: PROJECT, name: '主稿 v3', channelId: 3, topicId: 30, myRole: 'editor', ownerId: 1, createdAt: T0, lastActivityAt: T0, archived: false,
    deletedAt: null,
    settings: {
      compiler: 'pdflatex', mainFileId: FILE, shellEscape: 'off', autoCompile: true, formatCache: true, fastPass: true, memoize: true,
      includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null, spellLang: 'en', channelRole: 'editor',
    },
    files: [], members: [{ userId: 1, role: 'owner', source: 'explicit' }, { userId: 2, role: 'commenter', source: 'explicit' }],
    ...over,
  };
}

/**
 * Stubs fetch with the requests the comment components make on their own (the paper, the channel list,
 * the paper's channel topics) plus `routes`; returns the stub and a finder for the JSON body of a call.
 */
export function stubCommentsApi(routes: Record<string, unknown> = {}) {
  const stub = stubJsonFetch({
    [`GET /api/projects/${PROJECT}`]: { project: projectDetail() },
    'GET /api/channels': { channels: [] },
    'GET /api/channels/3/topics': { topics: [] },
    ...routes,
  });
  const bodyOf = <B>(method: string, path: string): B | undefined => {
    const call = stub.fn.mock.calls.find(([url, init]) => (init?.method ?? 'GET') === method && url.split('?')[0] === path);
    return call ? (JSON.parse(call[1]!.body as string) as B) : undefined;
  };
  return { ...stub, bodyOf };
}
