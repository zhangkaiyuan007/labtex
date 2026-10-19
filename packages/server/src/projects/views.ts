// Project rows and their API shapes (ARCH §3.3, §4.7): ProjectRow for other modules, ProjectSummary for
// lists and events, ProjectDetail for the workspace.

import type {
  ChannelProjectRole, Compiler, FileEntry, ProjectDetail, ProjectMember, ProjectRole, ProjectRow, ProjectSettings,
  ProjectSummary, ShellEscape,
} from '@labtex/shared';
import type { Db } from '../contracts.ts';

/** A `projects` row as stored. */
export interface ProjectDbRow {
  id: number;
  name: string;
  channel_id: number;
  channel_role: ChannelProjectRole;
  main_file_id: number | null;
  compiler: Compiler;
  shell_escape: ShellEscape;
  auto_compile: number;
  format_cache: number;
  fast_pass: number;
  memoize: number;
  include_only: string | null;
  include_only_by: number | null;
  compile_timeout_ms: number | null;
  spell_lang: 'en' | 'off';
  created_by: number;
  created_at: number;
  updated_at: number;
  last_activity_at: number;
  archived_at: number | null;
  deleted_at: number | null;
}

export function loadProjectRow(db: Db, projectId: number): ProjectDbRow | null {
  return db.get<ProjectDbRow>(`SELECT * FROM projects WHERE id = ?`, projectId) ?? null;
}

export function toProjectRow(r: ProjectDbRow): ProjectRow {
  return {
    id: r.id, name: r.name, channelId: r.channel_id, channelRole: r.channel_role, mainFileId: r.main_file_id,
    compiler: r.compiler, shellEscape: r.shell_escape, autoCompile: r.auto_compile === 1, formatCache: r.format_cache === 1,
    fastPass: r.fast_pass === 1, memoize: r.memoize === 1, includeOnly: parseIncludeOnly(r.include_only),
    includeOnlyBy: r.include_only_by, compileTimeoutMs: r.compile_timeout_ms, spellLang: r.spell_lang,
    createdBy: r.created_by, createdAt: r.created_at, archivedAt: r.archived_at, deletedAt: r.deleted_at,
  };
}

function parseIncludeOnly(v: string | null): string[] | null {
  if (v === null) return null;
  try {
    const a: unknown = JSON.parse(v);
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

export function toSettings(r: ProjectDbRow): ProjectSettings {
  return {
    compiler: r.compiler, mainFileId: r.main_file_id, shellEscape: r.shell_escape, autoCompile: r.auto_compile === 1,
    formatCache: r.format_cache === 1, fastPass: r.fast_pass === 1, memoize: r.memoize === 1,
    includeOnly: parseIncludeOnly(r.include_only), includeOnlyBy: r.include_only_by, compileTimeoutMs: r.compile_timeout_ms,
    spellLang: r.spell_lang, channelRole: r.channel_role,
  };
}

export function topicIdOf(db: Db, projectId: number): number | null {
  return db.get<{ id: number }>(`SELECT id FROM topics WHERE project_id = ?`, projectId)?.id ?? null;
}

export function ownerIdOf(db: Db, projectId: number): number | null {
  return db.get<{ user_id: number }>(`SELECT user_id FROM project_members WHERE project_id = ? AND role = 'owner'`, projectId)?.user_id ?? null;
}

/** ProjectSummary without myRole: the shape of `project.upsert` events. */
export function summaryBase(db: Db, r: ProjectDbRow): Omit<ProjectSummary, 'myRole'> {
  return {
    id: r.id, name: r.name, channelId: r.channel_id, topicId: topicIdOf(db, r.id) ?? 0,
    ownerId: ownerIdOf(db, r.id) ?? r.created_by, createdAt: r.created_at, lastActivityAt: r.last_activity_at,
    archived: r.archived_at !== null, deletedAt: r.deleted_at,
  };
}

export function toSummary(db: Db, r: ProjectDbRow, myRole: ProjectRole): ProjectSummary {
  return { ...summaryBase(db, r), myRole };
}

export function filesOf(db: Db, projectId: number): FileEntry[] {
  return db.all<{ id: number; path: string; kind: FileEntry['kind']; size: number; content_hash: string | null; updated_at: number }>(
    `SELECT id, path, kind, size, content_hash, updated_at FROM files WHERE project_id = ? ORDER BY path`, projectId)
    .map(f => ({ id: f.id, path: f.path, kind: f.kind, size: f.size, contentHash: f.content_hash, updatedAt: f.updated_at }));
}

/**
 * The paper's people: explicit members with their own role, then the channel members who derive the
 * channel's default role (non-guests of a live channel, when channel_role ≠ 'none') and have no explicit
 * row. Site admins are not listed: their access is a fallback, not membership.
 */
export function membersOf(db: Db, r: ProjectDbRow): ProjectMember[] {
  const explicit = db.all<{ user_id: number; role: ProjectRole }>(
    `SELECT user_id, role FROM project_members WHERE project_id = ?
      ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 WHEN 'commenter' THEN 2 ELSE 3 END, added_at, user_id`, r.id);
  const out: ProjectMember[] = explicit.map(m => ({ userId: m.user_id, role: m.role, source: 'explicit' }));
  if (r.channel_role === 'none') return out;
  const derived = db.all<{ user_id: number }>(
    `SELECT cm.user_id FROM channel_members cm
       JOIN channels c ON c.id = cm.channel_id
       JOIN users u ON u.id = cm.user_id
      WHERE cm.channel_id = ? AND c.archived_at IS NULL AND u.site_role <> 'guest' AND u.disabled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = cm.user_id)
      ORDER BY cm.joined_at, cm.user_id`, r.channel_id, r.id);
  for (const d of derived) out.push({ userId: d.user_id, role: r.channel_role, source: 'channel' });
  return out;
}

export function toDetail(db: Db, r: ProjectDbRow, myRole: ProjectRole): ProjectDetail {
  return { ...toSummary(db, r, myRole), settings: toSettings(r), files: filesOf(db, r.id), members: membersOf(db, r) };
}
