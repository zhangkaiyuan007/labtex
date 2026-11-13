// The tools labtex offers MCP clients (ARCH §7.7). Every tool acts as the token's owner, with exactly the rights
// the owner has on the paper (the same can() as the HTTP API), and goes through the same services: an edit is a
// Yjs transaction co-authors see live (ChangeOrigin 'agent'), a reply is a comment-thread message, a compile is
// a manual compile.
//
// Paths are project paths ("sections/intro.tex"). Texts are returned with line numbers, as editors and agents
// expect; the numbers are not part of the file.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  can, checkPath, extractSections, gitCloneCommand, HttpError, isTextName,
  type CommentThread, type LogEntry, type Message, type ParsedLog, type ProjectAction, type ProjectRole, type ProjectRow,
} from '@labtex/shared';
import { z } from 'zod';
import { redactMessagesFor } from '../access/redact.ts';
import type { Deps, SnapshotFile } from '../contracts.ts';
import { ToolError, type Tool } from './protocol.ts';
import type { PdfLinks } from './links.ts';

export interface McpContext {
  deps: Deps;
  userId: number;
  /** Who is acting for the user, for the marks on what it writes ('Claude Code', 'Codex', 'AI 助手'). */
  agent: string;
  /** The site's public origin (links, the git address). */
  origin: string;
  links: PdfLinks;
  /** Counts one compile / one message; throws ToolError when the user is over the admin's limit. */
  limit(kind: 'compile' | 'message'): void;
}

/** Someone else typing this close to an edit, this recently, makes edit_file wait (DESIGN §2.4's "editing"). */
const COLLISION_LINES = 2;
const COLLISION_MS = 15_000;
const EDIT_ATTEMPTS = 5;
const READ_DEFAULT_LINES = 2000;
const SEARCH_MAX_HITS = 200;
const COMPILE_POLL_MS = 400;

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

const paperId = z.int().min(1).describe('The paper\'s id (from list_papers).');
const pathArg = (what = 'Project path of the file, e.g. "main.tex" or "sections/intro.tex".') => z.string().min(1).max(1024).describe(what);

interface Paper { project: ProjectRow; role: ProjectRole; archived: boolean }

const ACTION_WORDS: Partial<Record<ProjectAction, string>> = {
  'file.write': 'edit files of', 'compile.run': 'compile', 'comment.read': 'read the comments of',
  'comment.write': 'comment on',
};

function paper(ctx: McpContext, id: number, action: ProjectAction = 'project.read'): Paper {
  const role = ctx.deps.access.projectRole(ctx.userId, id);
  const project = ctx.deps.projects.get(id);
  if (!role || !project || project.deletedAt !== null) throw new ToolError(`No paper ${id} that you can access. Call list_papers.`);
  const archived = project.archivedAt !== null;
  if (!can(role, action, { archived })) {
    throw new ToolError(archived && action === 'file.write'
      ? `Paper ${id} is archived: it is read-only.`
      : `Your role on paper ${id} is ${role}: you may not ${ACTION_WORDS[action] ?? 'do this on'} it.`);
  }
  return { project, role, archived };
}

function cleanPath(raw: string): string {
  const c = checkPath(raw.replace(/^\.?\/+/, ''));
  if (!c.ok) throw new ToolError(`Bad path "${raw}": ${c.message}`);
  return c.path;
}

function fileAt(ctx: McpContext, projectId: number, raw: string): SnapshotFile {
  const path = cleanPath(raw);
  const f = ctx.deps.docs.getProjectSnapshot(projectId).files.find(x => x.path === path);
  if (!f) throw new ToolError(`No file "${path}" in paper ${projectId}. Call get_paper for the file list.`);
  return f;
}

function textFileAt(ctx: McpContext, projectId: number, raw: string): SnapshotFile {
  const f = fileAt(ctx, projectId, raw);
  if (f.kind !== 'text') throw new ToolError(`"${f.path}" is a binary file (${f.size} bytes). Use git for binary files.`);
  return f;
}

function iso(ms: number | null): string {
  return ms === null ? '—' : new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function names(ctx: McpContext, ids: Iterable<number | null>): Map<number, string> {
  const list = [...new Set([...ids].filter((x): x is number => x !== null))];
  if (list.length === 0) return new Map();
  const rows = ctx.deps.db.all<{ id: number; display_name: string }>(
    `SELECT id, display_name FROM users WHERE id IN (${list.map(() => '?').join(',')})`, ...list);
  return new Map(rows.map(r => [r.id, r.display_name]));
}

function numbered(text: string, from: number, to: number): string {
  const lines = text.split('\n');
  const width = String(to).length;
  return lines.slice(from - 1, to).map((l, k) => `${String(from + k).padStart(width)}\t${l}`).join('\n');
}

/** The 1-based line of a character offset. */
function lineOf(text: string, offset: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/** The innermost heading at or above `line` of a .tex text, as "3.2 Title" (no numbers across files here). */
function sectionAt(text: string, line: number): string | null {
  let found: string | null = null;
  for (const h of extractSections(text)) if (h.line <= line) found = h.title;
  return found;
}

/** Who else is typing in this file near these lines right now (presence, §5.7). */
function collision(ctx: McpContext, projectId: number, fileId: number, from: number, to: number): string | null {
  const now = Date.now();
  for (const u of ctx.deps.presence.get(projectId)) {
    if (u.userId === ctx.userId || u.fileId !== fileId || u.mode !== 'editing' || u.line === null) continue;
    if (now - u.lastInputAt > COLLISION_MS) continue;
    if (u.line >= from - COLLISION_LINES && u.line <= to + COLLISION_LINES) {
      return `${u.name} is typing at line ${u.line} of this file right now. Wait a minute and read the file again, or edit another part.`;
    }
  }
  return null;
}

function signature(ctx: McpContext): string {
  return `\n\n*（由 ${ctx.agent} 代写）*`;
}

// ---------------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------------

function tool<S extends z.ZodObject>(t: { name: string; title: string; description: string; input: S;
  annotations?: Tool<McpContext>['annotations']; run(ctx: McpContext, args: z.infer<S>): Promise<string> }): Tool<McpContext> {
  return t as unknown as Tool<McpContext>;
}

export const TOOLS: ReadonlyArray<Tool<McpContext>> = [
  tool({
    name: 'list_papers',
    title: 'List papers',
    description: 'The papers you can access, most recently active first, with their ids, channels and your role.',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const rows = ctx.deps.db.all<{ id: number; name: string; channel: string; archived_at: number | null; last_activity_at: number }>(
        `SELECT p.id, p.name, c.name AS channel, p.archived_at, p.last_activity_at FROM projects p JOIN channels c ON c.id = p.channel_id
          WHERE p.deleted_at IS NULL ORDER BY p.last_activity_at DESC, p.id DESC`);
      const lines: string[] = [];
      for (const r of rows) {
        const role = ctx.deps.access.projectRole(ctx.userId, r.id);
        if (!role) continue;
        lines.push(`paper_id=${r.id} · ${r.name} · #${r.channel} · your role: ${role} · last activity ${iso(r.last_activity_at)}${r.archived_at !== null ? ' · archived (read-only)' : ''}`);
      }
      return lines.length === 0 ? 'You have no papers.' : lines.join('\n');
    },
  }),

  tool({
    name: 'get_paper',
    title: 'Paper overview',
    description: 'One paper: its files, main file and compiler, who is editing which section right now, the last build, '
      + 'and its git address. Call this before editing, and avoid the sections people are editing.',
    input: z.strictObject({ paper_id: paperId }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id }) {
      const { project, role, archived } = paper(ctx, paper_id);
      const snap = ctx.deps.docs.getProjectSnapshot(paper_id);
      const status = ctx.deps.compile.status(paper_id);
      const b = status.build;
      const now = Date.now();
      const people = ctx.deps.presence.get(paper_id).filter(u => u.userId !== ctx.userId).map(u => {
        const where = [u.filePath, u.section ? `§${u.section.number ? `${u.section.number} ` : ''}${u.section.title}` : null, u.line ? `line ${u.line}` : null]
          .filter(Boolean).join(', ');
        const ago = Math.round((now - u.lastInputAt) / 1000);
        return `- ${u.name}: ${u.mode}${where ? ` in ${where}` : ''}${u.mode === 'editing' ? ` (last keystroke ${ago} s ago)` : ''}`;
      });
      return [
        `# ${project.name} (paper_id=${paper_id})`,
        `Your role: ${role}${archived ? ' · archived (read-only)' : ''}`,
        `Main file: ${snap.mainPath ?? '(none)'} · compiler: ${project.compiler}`,
        `Git: ${gitCloneCommand(ctx.origin, paper_id)}  (password: a personal access token with git scope)`,
        '',
        `## Files (${snap.files.length})`,
        ...snap.files.map(f => `- ${f.path}${f.kind === 'binary' ? ` (binary, ${f.size} bytes)` : ''}`),
        '',
        '## Who is here now',
        ...(people.length > 0 ? people : ['- nobody else']),
        '',
        '## Last build',
        b ? `${b.stage} build ${b.outcome}, ${b.errors} errors, ${b.warnings} warnings${b.pageCount !== null ? `, ${b.pageCount} pages` : ''}, finished ${iso(b.finishedAt)}`
          + (status.state.dirty ? ' · the paper changed since' : '') : 'none yet',
      ].join('\n');
    },
  }),

  tool({
    name: 'read_file',
    title: 'Read a file',
    description: 'A text file of the paper, with line numbers (the numbers and the tab after them are not part of the file). '
      + 'Co-authors may be editing it live, so read again before an edit if some time has passed.',
    input: z.strictObject({
      paper_id: paperId,
      path: pathArg(),
      offset: z.int().min(1).optional().describe('First line to return (1-based). Default 1.'),
      limit: z.int().min(1).max(10_000).optional().describe(`How many lines. Default ${READ_DEFAULT_LINES}.`),
    }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id, path, offset, limit }) {
      paper(ctx, paper_id);
      const f = textFileAt(ctx, paper_id, path);
      const text = ctx.deps.docs.getText(f.fileId);
      const total = text.split('\n').length;
      const from = Math.min(offset ?? 1, total);
      const to = Math.min(total, from + (limit ?? READ_DEFAULT_LINES) - 1);
      return `${f.path} — lines ${from}–${to} of ${total}\n${numbered(text, from, to)}`;
    },
  }),

  tool({
    name: 'search',
    title: 'Search the paper',
    description: 'Finds a literal string in every text file of the paper. Returns path:line: text for each hit.',
    input: z.strictObject({
      paper_id: paperId,
      query: z.string().min(1).max(500).describe('The text to find (literal, not a regular expression).'),
      case_sensitive: z.boolean().optional().describe('Default false.'),
    }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id, query, case_sensitive }) {
      paper(ctx, paper_id);
      const needle = case_sensitive ? query : query.toLowerCase();
      const hits: string[] = [];
      for (const f of ctx.deps.docs.getProjectSnapshot(paper_id).files) {
        if (f.kind !== 'text') continue;
        const lines = (f.text ?? ctx.deps.docs.getText(f.fileId)).split('\n');
        for (let i = 0; i < lines.length && hits.length < SEARCH_MAX_HITS; i++) {
          const line = lines[i]!;
          if ((case_sensitive ? line : line.toLowerCase()).includes(needle)) hits.push(`${f.path}:${i + 1}: ${line.trim().slice(0, 200)}`);
        }
      }
      if (hits.length === 0) return `No match for "${query}".`;
      return `${hits.length}${hits.length >= SEARCH_MAX_HITS ? '+' : ''} matches:\n${hits.join('\n')}`;
    },
  }),

  tool({
    name: 'edit_file',
    title: 'Edit a file',
    description: 'Replaces old_string with new_string in a text file. The change appears live in co-authors\' editors. '
      + 'old_string must match the current text exactly (without line numbers) and occur exactly once, unless replace_all. '
      + 'Prefer small edits; refused while someone else is typing on those lines.',
    input: z.strictObject({
      paper_id: paperId,
      path: pathArg(),
      old_string: z.string().min(1).describe('Exact text to replace.'),
      new_string: z.string().describe('Replacement text.'),
      replace_all: z.boolean().optional().describe('Replace every occurrence. Default false.'),
    }),
    annotations: { destructiveHint: false },
    async run(ctx, { paper_id, path, old_string, new_string, replace_all }) {
      paper(ctx, paper_id, 'file.write');
      const f = textFileAt(ctx, paper_id, path);
      for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
        const current = ctx.deps.docs.getText(f.fileId);
        const first = current.indexOf(old_string);
        if (first < 0) throw new ToolError(`old_string not found in ${f.path}. Read the file again: a co-author may have changed it.`);
        const count = current.split(old_string).length - 1;
        if (count > 1 && !replace_all) {
          throw new ToolError(`old_string occurs ${count} times in ${f.path}. Include more surrounding text, or set replace_all.`);
        }
        const next = replace_all ? current.split(old_string).join(new_string) : current.slice(0, first) + new_string + current.slice(first + old_string.length);
        if (next === current) return 'No change: new_string equals old_string.';
        const fromLine = lineOf(current, first);
        const toLine = replace_all ? lineOf(current, current.lastIndexOf(old_string) + old_string.length) : lineOf(current, first + old_string.length);
        const busy = collision(ctx, paper_id, f.fileId, fromLine, toLine);
        if (busy) throw new ToolError(busy);
        const r = await ctx.deps.docs.replaceTextIf(f.fileId, current, next, { userId: ctx.userId, reason: 'agent' });
        if (!r.stale) {
          const section = /\.tex$/i.test(f.path) ? sectionAt(next, fromLine) : null;
          return `Edited ${f.path}${count > 1 ? ` (${count} places)` : ` at line ${fromLine}`}${section ? `, in "${section}"` : ''}. Co-authors see it live.`;
        }
      }
      throw new ToolError(`${f.path} kept changing while editing (co-authors are typing). Read it again and retry.`);
    },
  }),

  tool({
    name: 'write_file',
    title: 'Write a file',
    description: 'Creates a text file, or replaces a text file\'s whole content (only the lines that differ change, live). '
      + 'Use edit_file for changes inside an existing file. Binary files (figures) go through git.',
    input: z.strictObject({ paper_id: paperId, path: pathArg(), content: z.string().describe('The complete file content.') }),
    annotations: { destructiveHint: true },
    async run(ctx, { paper_id, path, content }) {
      paper(ctx, paper_id, 'file.write');
      const clean = cleanPath(path);
      const limits = ctx.deps.settings.get().limits;
      if (Buffer.byteLength(content) > limits.maxTextFileMb * 1024 * 1024) throw new ToolError(`Over the ${limits.maxTextFileMb} MB limit for a text file.`);
      const snap = ctx.deps.docs.getProjectSnapshot(paper_id);
      const existing = snap.files.find(x => x.path === clean);
      if (existing) {
        if (existing.kind !== 'text') throw new ToolError(`"${clean}" is a binary file; it cannot be overwritten with text.`);
        for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
          const current = ctx.deps.docs.getText(existing.fileId);
          const r = await ctx.deps.docs.replaceTextIf(existing.fileId, current, content, { userId: ctx.userId, reason: 'agent' });
          if (!r.stale) return r.changed ? `Replaced the content of ${clean}.` : `No change: ${clean} already has this content.`;
        }
        throw new ToolError(`${clean} kept changing while writing. Read it again and retry.`);
      }
      if (!isTextName(clean)) throw new ToolError(`"${clean}" is not a text file name (.tex, .bib, .sty, …). Binary files go through git.`);
      if (limits.maxFilesPerProject > 0 && snap.files.length >= limits.maxFilesPerProject) {
        throw new ToolError(`The paper has reached the admin's limit of ${limits.maxFilesPerProject} files.`);
      }
      await ctx.deps.docs.writeFile(paper_id, clean, { kind: 'text', text: content }, { userId: ctx.userId, reason: 'agent' });
      return `Created ${clean}.`;
    },
  }),

  tool({
    name: 'move_file',
    title: 'Rename or move a file',
    description: 'Renames or moves a file or folder. Comments and open editors follow it.',
    input: z.strictObject({ paper_id: paperId, from: pathArg('Current path.'), to: pathArg('New path.') }),
    async run(ctx, { paper_id, from, to }) {
      paper(ctx, paper_id, 'file.write');
      const f = fileAt(ctx, paper_id, from);
      ctx.deps.docs.moveFile(f.fileId, cleanPath(to), { userId: ctx.userId, reason: 'agent' });
      return `Moved ${f.path} to ${cleanPath(to)}.`;
    },
  }),

  tool({
    name: 'delete_file',
    title: 'Delete a file',
    description: 'Deletes a file. The main file cannot be deleted. History keeps every version.',
    input: z.strictObject({ paper_id: paperId, path: pathArg() }),
    annotations: { destructiveHint: true },
    async run(ctx, { paper_id, path }) {
      paper(ctx, paper_id, 'file.write');
      const f = fileAt(ctx, paper_id, path);
      if (f.path === ctx.deps.docs.getProjectSnapshot(paper_id).mainPath) throw new ToolError(`${f.path} is the main file; it cannot be deleted.`);
      await ctx.deps.docs.deleteFile(f.fileId, { userId: ctx.userId, reason: 'agent' });
      return `Deleted ${f.path}. (History keeps it.)`;
    },
  }),

  tool({
    name: 'compile',
    title: 'Compile',
    description: 'Compiles the paper on the server (a full build, bibliography included), waits for it, and returns the '
      + 'outcome with the errors and warnings (file, line, message). Everyone with the paper open sees the new PDF.',
    input: z.strictObject({ paper_id: paperId }),
    async run(ctx, { paper_id }) {
      paper(ctx, paper_id, 'compile.run');
      ctx.limit('compile');
      const t0 = Date.now();
      const accepted = ctx.deps.compile.request({ projectId: paper_id, userId: ctx.userId, trigger: 'manual', mode: 'full' });
      let build = accepted.status === 'cached' ? accepted.build : null;
      const deadline = t0 + ctx.deps.settings.get().compile.fullTimeoutMs + 60_000;
      while (!build) {
        if (Date.now() > deadline) throw new ToolError('The build is taking too long; call get_paper later for its result.');
        await new Promise(r => setTimeout(r, COMPILE_POLL_MS));
        const s = ctx.deps.compile.status(paper_id);
        if (s.build && s.build.stage === 'full' && s.build.finishedAt >= t0) build = s.build;
      }
      const head = `Build ${build.outcome}${build.outcomeReason ? ` (${build.outcomeReason})` : ''}: ${build.errors} errors, ${build.warnings} warnings`
        + `${build.pageCount !== null ? `, ${build.pageCount} pages` : ''}${build.cacheHit ? ' (unchanged since the last build)' : ''}.`;
      const log = await readParsedLog(ctx, paper_id, build.buildId);
      if (!log) return head;
      const show = (e: LogEntry) => `- ${e.path ?? '?'}${e.line !== null ? `:${e.line}` : ''}: ${e.message}${e.content ? `\n    ${e.content.trim().split('\n').join('\n    ')}` : ''}`;
      const errors = log.entries.filter(e => e.level === 'error');
      const warnings = log.entries.filter(e => e.level === 'warning');
      return [
        head,
        ...(errors.length > 0 ? ['', 'Errors:', ...errors.slice(0, 20).map(show)] : []),
        ...(warnings.length > 0 ? ['', 'Warnings:', ...warnings.slice(0, 10).map(show)] : []),
        ...(build.hasPdf ? ['', 'The PDF: get_pdf_link.'] : []),
      ].join('\n');
    },
  }),

  tool({
    name: 'get_compile_log',
    title: 'Compile log',
    description: 'The end of the raw TeX log of the latest build, for what compile\'s summary does not show.',
    input: z.strictObject({ paper_id: paperId, lines: z.int().min(10).max(5000).optional().describe('How many lines from the end. Default 200.') }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id, lines }) {
      paper(ctx, paper_id);
      const b = ctx.deps.compile.status(paper_id).build;
      if (!b) throw new ToolError('No build yet. Call compile.');
      const path = ctx.deps.compile.artifactPath(paper_id, b.buildId, 'output.log');
      if (!path) throw new ToolError('This build has no log.');
      const all = (await readFile(path, 'utf8')).split('\n');
      const n = lines ?? 200;
      return `Last ${Math.min(n, all.length)} of ${all.length} lines of the ${b.stage} build's log:\n${all.slice(-n).join('\n')}`;
    },
  }),

  tool({
    name: 'get_pdf_link',
    title: 'PDF download link',
    description: 'A link to the latest PDF, valid for 15 minutes and usable without a token (e.g. curl -o paper.pdf <link>).',
    input: z.strictObject({ paper_id: paperId }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id }) {
      const { project } = paper(ctx, paper_id);
      const b = ctx.deps.compile.status(paper_id).build;
      if (!b?.hasPdf) throw new ToolError('No PDF yet. Call compile.');
      const url = ctx.links.create(ctx.userId, paper_id, b.buildId, project.name);
      return `${url}\n(${b.stage} build of ${iso(b.finishedAt)}${b.pageCount !== null ? `, ${b.pageCount} pages` : ''}; valid for 15 minutes)`;
    },
  }),

  tool({
    name: 'list_comments',
    title: 'List comments',
    description: 'Comment threads anchored in the paper\'s text, with the quoted text, where they are, and their replies.',
    input: z.strictObject({
      paper_id: paperId,
      status: z.enum(['open', 'resolved', 'all']).optional().describe('Default open.'),
      path: pathArg('Only the threads of this file.').optional(),
    }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id, status, path }) {
      paper(ctx, paper_id, 'comment.read');
      const fileId = path === undefined ? undefined : fileAt(ctx, paper_id, path).fileId;
      const threads = ctx.deps.comments.list(ctx.userId, paper_id, { status: status ?? 'open', ...(fileId !== undefined ? { fileId } : {}) });
      if (threads.length === 0) return 'No comment threads.';
      const who = names(ctx, threads.flatMap(t => t.messages.map(m => m.authorId)));
      return threads.map(t => formatThread(t, who)).join('\n\n');
    },
  }),

  tool({
    name: 'reply_comment',
    title: 'Reply to a comment',
    description: 'Adds a reply to a comment thread, as you, marked as written by the AI assistant.',
    input: z.strictObject({ paper_id: paperId, thread_id: z.int().min(1), body: z.string().min(1).max(8000).describe('Markdown.') }),
    async run(ctx, { paper_id, thread_id, body }) {
      paper(ctx, paper_id, 'comment.write');
      threadOf(ctx, paper_id, thread_id);
      ctx.deps.comments.reply(ctx.userId, thread_id, { body: body + signature(ctx), clientNonce: randomUUID() });
      return `Replied to thread ${thread_id}.`;
    },
  }),

  tool({
    name: 'resolve_comment',
    title: 'Resolve a comment',
    description: 'Marks a comment thread resolved (or open again). Resolve only when the comment has been addressed.',
    input: z.strictObject({ paper_id: paperId, thread_id: z.int().min(1), resolved: z.boolean().optional().describe('Default true.') }),
    async run(ctx, { paper_id, thread_id, resolved }) {
      const { role } = paper(ctx, paper_id, 'comment.write');
      threadOf(ctx, paper_id, thread_id);
      ctx.deps.comments.patch(ctx.userId, role, thread_id, { resolved: resolved ?? true });
      return `Thread ${thread_id} is ${resolved === false ? 'open again' : 'resolved'}.`;
    },
  }),

  tool({
    name: 'read_discussion',
    title: 'Read the paper\'s discussion',
    description: 'The latest messages of the paper\'s topic in its channel, where co-authors discuss it (requests, decisions).',
    input: z.strictObject({ paper_id: paperId, limit: z.int().min(1).max(100).optional().describe('Default 30.') }),
    annotations: { readOnlyHint: true },
    async run(ctx, { paper_id, limit }) {
      paper(ctx, paper_id);
      const topicId = ctx.deps.projects.topicIdOf(paper_id);
      if (topicId === null || !ctx.deps.access.topicAccess(ctx.userId, topicId).canRead) throw new ToolError('This paper has no discussion you can read.');
      const page = ctx.deps.messages.listByTopic(topicId, { limit: limit ?? 30 });
      const messages = redactMessagesFor(ctx.deps.access, ctx.userId, page.messages).sort((a, b) => a.id - b.id);
      if (messages.length === 0) return 'No messages yet.';
      const who = names(ctx, messages.map(m => m.authorId));
      return messages.map(m => formatMessage(m, who)).filter(Boolean).join('\n');
    },
  }),

  tool({
    name: 'post_message',
    title: 'Post to the paper\'s discussion',
    description: 'Posts a message to the paper\'s topic, as you, marked as written by the AI assistant. Use it to report '
      + 'what you changed when the user asks you to tell the co-authors.',
    input: z.strictObject({ paper_id: paperId, text: z.string().min(1).max(8000).describe('Markdown.') }),
    async run(ctx, { paper_id, text }) {
      paper(ctx, paper_id);
      const topicId = ctx.deps.projects.topicIdOf(paper_id);
      if (topicId === null || !ctx.deps.access.topicAccess(ctx.userId, topicId).canPost) throw new ToolError('You may not post in this paper\'s discussion.');
      ctx.limit('message');
      const m = ctx.deps.messages.insert({
        container: { kind: 'topic', topicId }, authorId: ctx.userId, kind: 'text', body: text + signature(ctx), clientNonce: randomUUID(),
      });
      ctx.deps.channels.publishMessageCreated(m.id);
      return 'Posted.';
    },
  }),
];

function threadOf(ctx: McpContext, projectId: number, threadId: number): void {
  const row = ctx.deps.db.get<{ project_id: number }>(`SELECT project_id FROM comment_threads WHERE id = ?`, threadId);
  if (!row || row.project_id !== projectId) throw new ToolError(`No comment thread ${threadId} in paper ${projectId}. Call list_comments.`);
}

function formatThread(t: CommentThread, who: ReadonlyMap<number, string>): string {
  const state = t.resolvedAt !== null ? 'resolved' : t.detachedAt !== null ? 'detached (its text was deleted)' : 'open';
  const quoted = t.quotedText.length > 300 ? `${t.quotedText.slice(0, 300)}…` : t.quotedText;
  return [
    `thread_id=${t.id} · ${t.pathHint}:${t.lineHint} · ${state}`,
    `  on: "${quoted.replace(/\n/g, ' ')}"`,
    ...t.messages.filter(m => !m.deleted).map(m => `  ${who.get(m.authorId ?? -1) ?? '?'} (${iso(m.createdAt)}): ${m.body.replace(/\n/g, '\n    ')}`),
  ].join('\n');
}

function formatMessage(m: Message, who: ReadonlyMap<number, string>): string {
  if (m.deleted) return '';
  const author = who.get(m.authorId ?? -1) ?? 'labtex';
  if (m.kind === 'system') return `[${iso(m.createdAt)}] (${m.system?.type ?? 'system'})`;
  const quote = m.anchor && !m.anchor.redacted ? `\n    > ${m.anchor.pathHint}:${m.anchor.lineHint}: ${m.anchor.quotedText.slice(0, 300).replace(/\n/g, ' ')}` : '';
  return `[${iso(m.createdAt)}] ${author}: ${m.body.replace(/\n/g, '\n    ')}${quote}`;
}

async function readParsedLog(ctx: McpContext, projectId: number, buildId: string): Promise<ParsedLog | null> {
  const path = ctx.deps.compile.artifactPath(projectId, buildId, 'log.json');
  if (!path) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8')) as ParsedLog;
  } catch {
    return null;
  }
}

/** A failing tool's text: what went wrong, for the model to act on. */
export function toolErrorText(err: unknown): string | null {
  if (err instanceof ToolError) return err.message;
  if (err instanceof HttpError) return err.message;
  return null;
}
