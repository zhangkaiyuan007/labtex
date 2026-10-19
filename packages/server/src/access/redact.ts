// Per-reader redaction of messages (ARCH §2.3, §4.3): a reader without project.read on the paper a message
// points into must not learn its text. Used by every HTTP response that returns messages (#37, #46, #47,
// #89, #93, #98) and by SSE (EventHub runs the same function on live delivery and on replay).
//
//   quote anchor          → quotedText '', pathHint '', section null, lineHint 0, lineEnd 0, redacted: true
//   promotedThread        → null
//   compile_failed card   → firstError null, mainPath ''
//   comments_digest chip  → sections []                 (section titles)
//   history_restored chip → each path ''                 (file names; the count stays for "2 个文件")
// The last three are WP0 additions to the §2.3 list: system lines in a paper topic carry the same kind of
// text as a quote's pathHint and section, and anyone who can read the channel can read the paper topic.
//
// Presence summaries (§5.7) follow the same idea: redactPresence() is the one filter and redaction of a
// paper's `presence.project` for a reader, and presenceForViewer() builds the summary that
// PresenceService.forViewer returns (WP3's CollabPresence and the test fake both use it), so the SSE event and
// GET /api/live (#47) cannot drift apart.

import type * as T from '@labtex/shared';
import type { AccessService, Db, PublishOptions } from '../contracts.ts';
import { canReadProjectFor } from './access.ts';

/** System events that carry paper content (paths, section titles, log lines). */
const PAPER_SYSTEM_EVENTS: ReadonlySet<T.SystemEvent['type']> = new Set(['compile_failed', 'comments_digest', 'history_restored']);

/** True when the message carries anything redactMessage() may remove. */
export function needsRedaction(m: T.Message): boolean {
  return m.anchor !== null || m.promotedThread !== null || (m.system !== null && PAPER_SYSTEM_EVENTS.has(m.system.type));
}

/**
 * Returns `m` itself when nothing needs hiding from this reader, otherwise a redacted copy (the input is
 * never mutated, so one Message object can be shared between readers).
 */
export function redactMessage(m: T.Message, canReadProject: (projectId: number) => boolean): T.Message {
  let out = m;
  const projectId = m.anchor?.projectId;
  if (m.anchor && projectId !== undefined && !canReadProject(projectId)) {
    out = {
      ...out,
      anchor: { ...m.anchor, quotedText: '', pathHint: '', section: null, lineHint: 0, lineEnd: 0, redacted: true },
      promotedThread: null,
    };
  } else if (m.promotedThread !== null && projectId === undefined) {
    // A promoted quote always has an anchor; without one there is no project to check, so fail closed.
    out = { ...out, promotedThread: null };
  }
  const system = m.system === null ? null : redactSystem(m.system, canReadProject);
  if (system !== m.system) out = { ...out, system };
  return out;
}

function redactSystem(e: T.SystemEvent, canReadProject: (projectId: number) => boolean): T.SystemEvent {
  switch (e.type) {
    case 'compile_failed':
      if (e.firstError === null && e.mainPath === '') return e;
      return canReadProject(e.projectId) ? e : { ...e, firstError: null, mainPath: '' };
    case 'comments_digest':
      if (e.sections.length === 0) return e;
      return canReadProject(e.projectId) ? e : { ...e, sections: [] };
    case 'history_restored':
      if (e.paths === null || e.paths.every(p => p === '')) return e;
      return canReadProject(e.projectId) ? e : { ...e, paths: e.paths.map(() => '') };
    default:
      return e;
  }
}

type MessageEvent = Extract<T.ServerEvent, { type: 'message.created' | 'message.updated' }>;

/**
 * PublishOptions for a message.created / message.updated event: redacts per recipient with their own
 * project roles. Returns {} when the message has nothing to redact (no per-reader work at all).
 */
export function messageEventOptions(access: AccessService, ev: MessageEvent): PublishOptions {
  if (!needsRedaction(ev.message)) return {};
  return {
    redact: userId => {
      const message = redactMessage(ev.message, canReadProjectFor(access, userId));
      return message === ev.message ? ev : { ...ev, message };
    },
  };
}

/** Redacts a list of messages for one reader (HTTP responses). */
export function redactMessagesFor(access: AccessService, userId: number, messages: T.Message[]): T.Message[] {
  const canRead = canReadProjectFor(access, userId);
  return messages.map(m => redactMessage(m, canRead));
}

/** The paper fields of a presence summary; null for a deleted paper or one without its paper topic (§5.7). */
export function presencePaper(db: Db, projectId: number): { channelId: number; topicId: number; projectName: string } | null {
  const r = db.get<{ name: string; channel_id: number; topic_id: number }>(
    `SELECT p.name, p.channel_id, t.id AS topic_id FROM projects p JOIN topics t ON t.project_id = p.id
      WHERE p.id = ? AND p.deleted_at IS NULL`, projectId);
  return r ? { channelId: r.channel_id, topicId: r.topic_id, projectName: r.name } : null;
}

/**
 * A paper's presence summary as `viewerId` may see it (§5.7): unchanged with a role on the paper, the head count
 * only (`users: null`) when the viewer can just read the paper's channel, null when they can do neither.
 *
 * The head count a restricted reader gets is of the people *editing* (mode 'editing' after the idle check),
 * not of everyone present: it is all such a reader can see, and the UI shows it as "N 人在编辑" whenever it is
 * above 0 (DESIGN §2.2). Idle tabs and read-only viewers would otherwise light the paper up as being edited.
 * 0 is still sent, so a client that showed the paper drops it.
 */
export function redactPresence<E extends T.ProjectPresence>(access: AccessService, viewerId: number, ev: E): E | null {
  if (access.projectRole(viewerId, ev.projectId) !== null) return ev;
  if (!access.channelAccess(viewerId, ev.channelId).canRead) return null;
  const editing = ev.users ? ev.users.filter(u => u.mode === 'editing').length : ev.userCount;
  return { ...ev, userCount: editing, users: null };
}

/**
 * PresenceService.forViewer for a paper with `users` present: the redacted summary, or null for a deleted paper,
 * a paper without its topic, or a viewer outside its audience.
 */
export function presenceForViewer(deps: { db: Db; access: AccessService }, viewerId: number, projectId: number,
                                  users: T.PresenceUser[]): T.ProjectPresence | null {
  const paper = presencePaper(deps.db, projectId);
  if (!paper) return null;
  return redactPresence(deps.access, viewerId, { projectId, ...paper, userCount: users.length, users });
}
