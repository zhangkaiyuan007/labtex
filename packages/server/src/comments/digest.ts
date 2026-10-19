// The comments_digest line of a paper topic (ARCH §4.7, §8.7; DESIGN §1.2): comments stay out of the
// timeline, and the paper topic gets one merged line per person, action and 5-minute bucket instead —
// "张三 添加了 3 条批注 · §3.2". It is a system message (never unread), updated in place through
// ChannelService.upsertSystem under the systemKey of §4.7:
//
//   comments_digest:<action>:<projectId>:<userId>:<floor(now / 300000)>
//
// Each new thread (or resolution) adds its id and section and bumps count and rev. Read-merge-write runs
// without an await in between, so two requests cannot interleave on Node's single thread.

import { COMMENTS_DIGEST_WINDOW_MS, formatSection, sectionIndexAt, sectionsInDocument } from '@labtex/shared';
import type * as T from '@labtex/shared';
import type { Deps } from '../contracts.ts';
import { log } from '../log.ts';

/** Most section names kept on one digest line. */
export const DIGEST_SECTIONS_MAX = 8;

type Digest = Extract<T.SystemEvent, { type: 'comments_digest' }>;

export function digestKey(action: Digest['action'], projectId: number, userId: number, now: number): string {
  return `comments_digest:${action}:${projectId}:${userId}:${Math.floor(now / COMMENTS_DIGEST_WINDOW_MS)}`;
}

/** The digest after adding one thread to `prev` (or the first version); null when it is already counted. */
export function mergeDigest(prev: Digest | null, add: { projectId: number; userId: number; action: Digest['action']; threadId: number; section: string | null }): Digest | null {
  if (prev?.threadIds.includes(add.threadId)) return null;
  const sections = [...(prev?.sections ?? [])];
  if (add.section && !sections.includes(add.section) && sections.length < DIGEST_SECTIONS_MAX) sections.push(add.section);
  return {
    type: 'comments_digest',
    projectId: add.projectId,
    userId: add.userId,
    action: add.action,
    count: (prev?.count ?? 0) + 1,
    sections,
    threadIds: [...(prev?.threadIds ?? []), add.threadId],
    rev: (prev?.rev ?? 0) + 1,
  };
}

/**
 * Counts one thread into the digest of `userId` in the paper topic of `projectId`. Does nothing when the
 * project has no paper topic. A failure is logged, never thrown: the comment itself already succeeded.
 */
export function bumpDigest(deps: Deps, p: { projectId: number; userId: number; action: Digest['action']; threadId: number; section: string | null; now: number }): void {
  try {
    const topicId = deps.projects.topicIdOf(p.projectId);
    if (topicId === null) return;
    const key = digestKey(p.action, p.projectId, p.userId, p.now);
    const existing = deps.messages.bySystemKey(key)?.system;
    const prev = existing?.type === 'comments_digest' ? existing : null;
    const next = mergeDigest(prev, p);
    if (next) deps.channels.upsertSystem(key, topicId, next);
  } catch (err) {
    log.error('comments: digest update failed', { err, projectId: p.projectId, threadId: p.threadId });
  }
}

/**
 * The outline section that contains `line` of a project file, or null before the first heading or when the
 * file cannot be read. Numbers are the document's (shared/sections.ts sectionsInDocument, as the editor's
 * outline shows them): counted along the main file's \input / \include tree, so a chapter kept in its own file
 * goes on from the chapters before it; a file the main file does not reach is unnumbered (number null).
 */
export function sectionOfFile(deps: Deps, fileId: number | null, line: number): T.SectionRef | null {
  if (fileId === null) return null;
  try {
    const file = deps.db.get<{ project_id: number; path: string }>(`SELECT project_id, path FROM files WHERE id = ? AND kind = 'text'`, fileId);
    if (!file) return null;
    const rows = deps.db.all<{ id: number; path: string; kind: T.FileKind }>(`SELECT id, path, kind FROM files WHERE project_id = ?`, file.project_id);
    const main = deps.db.get<{ path: string | null }>(
      `SELECT f.path FROM projects p LEFT JOIN files f ON f.id = p.main_file_id AND f.kind = 'text' WHERE p.id = ?`, file.project_id);
    const textIds = new Map(rows.filter(r => r.kind === 'text').map(r => [r.path, r.id] as const));
    const textOf = (path: string) => {
      const id = path === file.path ? fileId : textIds.get(path);
      return id === undefined ? null : deps.docs.getText(id);
    };
    const items = sectionsInDocument(main?.path ?? null, file.path, textOf, new Set(rows.map(r => r.path)));
    const i = sectionIndexAt(items, line);
    return i < 0 ? null : { number: items[i]!.number, title: items[i]!.title };
  } catch {
    return null;
  }
}

/** '3.2 Setup' — the form a digest line lists (as CommitView.sections). */
export function digestSection(s: T.SectionRef | null): string | null {
  return s ? formatSection(s) : null;
}
