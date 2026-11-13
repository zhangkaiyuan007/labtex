// Request validators: one zod schema per Api key (ARCH §4.5). route() validates the JSON body (or, for
// GET, the query object) with API_SCHEMAS[key] and answers 422 `invalid` with the zod issues; the web
// forms reuse the same schemas for inline errors.
//
// Conventions
//  - Every object is strict: an unknown key is a client bug or a typo and is rejected.
//  - An empty request (Api's `Empty`) is `{}`; route() passes `{}` when there is no body or query.
//  - GET schemas receive query-string values, so their numbers are coerced from strings and their
//    flags are the literal '1' (as in Api).
//  - Bounds mirror the CHECK constraints of 0000-init.sql (§3.3) so a request that validates never
//    trips one. Limits that depend on runtime settings (invite lifetime, upload size, …) are checked by
//    the handlers, not here.
//  - The mapped-type annotation on API_SCHEMAS makes tsc reject a schema whose output does not match
//    Api[K]['req'], as well as a missing or an extra key.

import { z } from 'zod';
import type { Api } from './api.ts';
import { ColorIndexSchema } from './colors.ts';
import { MAX_ATTACHMENTS_PER_MESSAGE, PASSWORD_MIN_LENGTH, QUOTE_MAX_CHARS } from './constants.ts';
import { normalizePath, PATH_PROBLEM_MESSAGES, validatePath } from './paths.ts';
import { NET_STATS_MAX_WINDOW_MS } from './netq.ts';
import { RuntimeSettingsPatchSchema } from './settings.ts';
import type * as T from './types.ts';

// ---------------------------------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------------------------------

const empty: z.ZodType<Record<string, never>> = z.strictObject({});
const formData = z.instanceof(FormData);

/** Positive integer id in a JSON body. */
const id = () => z.int().min(1);
/** Integer from a query string ('42' → 42). */
const qInt = (min: number, max?: number) => {
  const n = z.coerce.number().int().min(min);
  return max === undefined ? n : n.max(max);
};
const qId = () => qInt(1);
const flag = z.literal('1');

/** A project path: NFC-normalised, then checked against the §3.4 rules. */
export const ProjectPathSchema = z
  .string()
  .transform(normalizePath)
  .superRefine((p, ctx) => {
    const problem = validatePath(p);
    if (problem) ctx.addIssue({ code: 'custom', message: PATH_PROBLEM_MESSAGES[problem], params: { problem } });
  });

const base64 = z.string().min(1).max(1024).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'not base64');
const clientNonce = z.string().min(1).max(64);
const messageBody = z.string().max(16_384);   // messages.body CHECK
const username = z.string().min(2).max(32).regex(/^[a-z0-9][a-z0-9_.-]*$/, '用户名只能用小写字母、数字和 _ . -，并以字母或数字开头');
const displayName = z.string().trim().min(1).max(64);
const password = z.string().min(PASSWORD_MIN_LENGTH, `密码至少 ${PASSWORD_MIN_LENGTH} 个字符`).max(1024);
const TOKEN_SCOPES = ['git:read', 'git:write', 'mcp'] as const satisfies readonly T.TokenScope[];
/** A new personal access token: a name to recognise it by and at least one scope, each once. */
const createToken = z.strictObject({
  name: z.string().trim().min(1, '给令牌起个名字').max(64),
  scopes: z.array(z.enum(TOKEN_SCOPES)).min(1, '至少选一项权限').max(TOKEN_SCOPES.length)
    .refine(s => new Set(s).size === s.length, '权限不能重复'),
});
/**
 * A snapshot sha in a body or query string. Only bounded here: the history handlers answer 404 unless it is
 * 40 lower-case hex digits naming one of the project's snapshots (or 'HEAD' / the empty tree where a diff
 * allows them), so a malformed sha reads exactly like an unknown one (§4.5, §7.5, §11 WP6), never 422.
 */
const shaRef = z.string().max(64);
const projectRoleBelowOwner = z.enum(['editor', 'commenter', 'viewer']);
const compiler = z.enum(['pdflatex', 'xelatex', 'lualatex']);

export const SectionRefSchema: z.ZodType<T.SectionRef> = z.strictObject({
  number: z.string().max(32).nullable(),
  title: z.string().max(200),
});

const editorPrefsShape = {
  fontSize: z.literal([12, 13, 14, 16, 18, 20]),
  lineHeight: z.enum(['compact', 'normal', 'wide']),
  keymap: z.enum(['default', 'emacs']),
  spellLang: z.enum(['en', 'off']),
  theme: z.enum(['system', 'light', 'dark']),
  editorTheme: z.enum(['follow', 'light']),
  motion: z.enum(['system', 'reduce', 'full']),
  showRecentEdits: z.boolean(),
  autoCompileTrigger: z.boolean(),
  sendOnEnter: z.boolean(),
};

export const EditorPrefsSchema: z.ZodType<T.EditorPrefs> = z.strictObject(editorPrefsShape);

/** Default editor preferences (§4.7 comments, DESIGN §2.9). */
export const DEFAULT_EDITOR_PREFS: T.EditorPrefs = {
  fontSize: 14, lineHeight: 'normal', keymap: 'default', spellLang: 'en', theme: 'system', editorTheme: 'follow',
  motion: 'system', showRecentEdits: true, autoCompileTrigger: true, sendOnEnter: true,
};

const anchorFields = {
  fileId: id(),
  pathHint: z.string().max(512),
  lineHint: z.int().min(1),
  lineEnd: z.int().min(1),
  from: base64,
  to: base64,
  quotedText: z.string().max(QUOTE_MAX_CHARS),
  section: SectionRefSchema.nullable(),
};

export const AnchorInputSchema: z.ZodType<T.AnchorInput> = z.strictObject(anchorFields);

export const PostMessageSchema: z.ZodType<T.PostMessage> = z
  .strictObject({
    body: messageBody,
    clientNonce,
    replyToId: id().optional(),
    quote: z.strictObject({ ...anchorFields, projectId: id() }).optional(),
    attachmentIds: z.array(id()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .refine(m => m.body.trim() !== '' || m.quote !== undefined || (m.attachmentIds?.length ?? 0) > 0, {
    message: '消息不能为空',
    path: ['body'],
  });

export const CreateInviteSchema: z.ZodType<T.CreateInvite> = z
  .strictObject({
    kind: z.enum(['site', 'channel', 'project']),
    targetId: id().optional(),
    role: z.enum(['admin', 'member', 'editor', 'commenter', 'viewer']),
    expiresInHours: z.int().min(1),          // upper bound: settings.limits.inviteMaxHours (handler)
    maxUses: z.int().min(1).nullable(),
    note: z.string().max(200).optional(),
  })
  .superRefine((v, ctx) => {
    // Mirrors the CHECK on invites (§3.3): site invites have no target; channel and project invites do.
    if ((v.kind === 'site') !== (v.targetId === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['targetId'], message: v.kind === 'site' ? '站点邀请没有目标' : '缺少邀请目标' });
    }
    const roles: readonly string[] = v.kind === 'project' ? ['editor', 'commenter', 'viewer'] : ['admin', 'member'];
    if (!roles.includes(v.role)) ctx.addIssue({ code: 'custom', path: ['role'], message: '这种邀请不能授予这个角色' });
  });

export const PatchProjectSchema: z.ZodType<T.PatchProject> = z.strictObject({
  compiler: compiler.optional(),
  mainFileId: id().nullable().optional(),
  shellEscape: z.enum(['off', 'restricted', 'full']).optional(),
  autoCompile: z.boolean().optional(),
  formatCache: z.boolean().optional(),
  fastPass: z.boolean().optional(),
  memoize: z.boolean().optional(),
  includeOnly: z.array(ProjectPathSchema).max(1000).nullable().optional(),
  compileTimeoutMs: z.int().min(500).nullable().optional(),   // upper bound: settings.compile.maxProjectTimeoutMs
  spellLang: z.enum(['en', 'off']).optional(),
  channelRole: z.enum(['none', 'viewer', 'commenter', 'editor']).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  channelId: id().optional(),
  archived: z.boolean().optional(),
});

export const CreateThreadSchema: z.ZodType<T.CreateThread> = z.strictObject({
  fileId: id(),
  from: base64,
  to: base64,
  quotedText: z.string().max(QUOTE_MAX_CHARS),
  lineHint: z.int().min(1),
  body: messageBody.refine(b => b.trim() !== '', '批注不能为空'),
  clientNonce,
});

/** Message paging (#37, #89): at most one cursor. */
const messagePage = z
  .strictObject({ before: qId().optional(), after: qId().optional(), around: qId().optional(), limit: qInt(1, 100).optional() })
  .refine(q => [q.before, q.after, q.around].filter(c => c !== undefined).length <= 1, {
    message: 'before、after、around 只能用一个',
  });

// ---------------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------------

export const API_SCHEMAS: { [K in keyof Api]: z.ZodType<Api[K]['req']> } = {
  // ---------- auth / me ----------
  'POST /api/auth/login': z.strictObject({ username: z.string().min(1).max(64), password: z.string().min(1).max(1024) }),
  'POST /api/auth/logout': empty,
  'GET /api/auth/me': empty,
  'POST /api/auth/register': z.strictObject({
    inviteToken: z.string().min(1).max(128),
    username,
    displayName,
    password,
    colorIndex: ColorIndexSchema.optional(),
  }),
  'PATCH /api/me': z.strictObject({
    displayName: displayName.optional(),
    email: z.email().max(254).nullable().optional(),
    colorIndex: ColorIndexSchema.optional(),
    editorPrefs: z.strictObject(editorPrefsShape).partial().optional(),
  }),
  'POST /api/me/password': z.strictObject({ oldPassword: z.string().min(1).max(1024), newPassword: password }),
  'GET /api/me/sessions': empty,
  'DELETE /api/me/sessions/:sessionId': empty,
  'GET /api/me/dictionary': empty,
  'PUT /api/me/dictionary/:word': empty,
  'DELETE /api/me/dictionary/:word': empty,
  'GET /api/me/tokens': empty,
  'POST /api/me/tokens': createToken,
  'DELETE /api/me/tokens/:tokenId': empty,
  'GET /api/users': empty,
  'GET /api/public/info': empty,

  // ---------- invites ----------
  'POST /api/invites': CreateInviteSchema,
  'GET /api/invites': z.strictObject({ kind: z.enum(['site', 'channel', 'project']), targetId: qId().optional() }),
  'DELETE /api/invites/:inviteId': empty,
  'GET /api/invites/lookup/:token': empty,
  'POST /api/invites/accept/:token': empty,

  // ---------- admin ----------
  'GET /api/admin/settings': empty,
  'PATCH /api/admin/settings': RuntimeSettingsPatchSchema,
  'GET /api/admin/users': empty,
  'PATCH /api/admin/users/:userId': z.strictObject({ siteRole: z.enum(['admin', 'member', 'guest']).optional(), disabled: z.boolean().optional() }),
  'POST /api/admin/users/:userId/reset-password': empty,
  'GET /api/admin/audit': z.strictObject({ before: qId().optional(), limit: qInt(1, 100).optional() }),
  'GET /api/admin/compile': empty,
  'GET /api/admin/net': z.strictObject({ windowMs: qInt(1, NET_STATS_MAX_WINDOW_MS).optional() }),

  // ---------- channels / topics / messages ----------
  'GET /api/channels': empty,
  'POST /api/channels': z.strictObject({
    name: z.string().trim().min(1).max(60),
    slug: z.string().min(1).max(48).regex(/^[a-z0-9][a-z0-9-]*$/, '只能用小写字母、数字和 -，并以字母或数字开头'),
    description: z.string().max(2000).optional(),
    visibility: z.enum(['public', 'private']),
  }),
  'PATCH /api/channels/:channelId': z.strictObject({
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().max(2000).optional(),
    visibility: z.enum(['public', 'private']).optional(),
    position: z.int().optional(),
    archived: z.boolean().optional(),
  }),
  'POST /api/channels/:channelId/join': empty,
  'POST /api/channels/:channelId/leave': empty,
  'GET /api/channels/:channelId/members': empty,
  'PUT /api/channels/:channelId/members/:userId': z.strictObject({ role: z.enum(['admin', 'member']) }),
  'DELETE /api/channels/:channelId/members/:userId': empty,
  'PATCH /api/channels/:channelId/notify': z.strictObject({ notify: z.enum(['all', 'mentions', 'none']) }),
  'GET /api/channels/:channelId/topics': z.strictObject({ includeClosed: flag.optional() }),
  'POST /api/channels/:channelId/topics': z.strictObject({
    title: z.string().trim().min(1).max(120),
    firstMessage: PostMessageSchema.optional(),
  }),
  'PATCH /api/topics/:topicId': z.strictObject({
    title: z.string().trim().min(1).max(120).optional(),
    pinned: z.boolean().optional(),
    closed: z.boolean().optional(),
    resolved: z.boolean().optional(),
  }),
  'POST /api/topics/:topicId/move': z.strictObject({ channelId: id() }),
  'PUT /api/topics/:topicId/pin': z.strictObject({ messageId: id().nullable() }),
  'POST /api/topics/:topicId/typing': empty,
  'GET /api/topics/recent': z.strictObject({ limit: qInt(1, 100).optional(), before: qInt(0).optional(), q: z.string().max(200).optional() }),
  'GET /api/channels/:channelId/messages': messagePage,
  'GET /api/channels/:channelId/projects': empty,
  'GET /api/channels/:channelId/attachments': z.strictObject({ before: qId().optional(), limit: qInt(1, 100).optional() }),
  'GET /api/messages/:messageId': empty,
  'GET /api/topics/:topicId/messages': messagePage,
  'POST /api/topics/:topicId/messages': PostMessageSchema,
  'POST /api/topics/:topicId/read': z.strictObject({ lastReadMessageId: id() }),
  'PATCH /api/messages/:messageId': z.strictObject({ body: messageBody.refine(b => b.trim() !== '', '消息不能为空') }),
  'DELETE /api/messages/:messageId': empty,
  'POST /api/messages/:messageId/reactions': z.strictObject({ emoji: z.string().min(1).max(16) }),
  'POST /api/messages/:messageId/to-comment': empty,
  'POST /api/attachments': formData,
  'GET /api/search': z.strictObject({
    q: z.string().trim().min(1).max(200),
    channelId: qId().optional(),
    topicId: qId().optional(),
    limit: qInt(1, 50).optional(),
  }),
  'GET /api/live': empty,

  // ---------- projects / files ----------
  'GET /api/projects': z.strictObject({ archived: flag.optional(), deleted: flag.optional() }),
  'POST /api/projects': z.strictObject({
    name: z.string().trim().min(1).max(200),
    channelId: id(),
    template: z.enum(['blank', 'article', 'article-zh']).optional(),
  }),
  'POST /api/projects/import': formData,
  'GET /api/projects/:projectId': empty,
  'PATCH /api/projects/:projectId': PatchProjectSchema,
  'DELETE /api/projects/:projectId': z.strictObject({ confirmName: z.string().max(200) }),
  'POST /api/projects/:projectId/undelete': empty,
  'PUT /api/projects/:projectId/members/:userId': z.strictObject({ role: projectRoleBelowOwner }),
  'DELETE /api/projects/:projectId/members/:userId': empty,
  'POST /api/projects/:projectId/transfer': z.strictObject({ userId: id() }),
  'POST /api/projects/:projectId/files': z
    .strictObject({ path: ProjectPathSchema, kind: z.enum(['text', 'folder']), text: z.string().optional() })
    .refine(f => f.kind === 'text' || f.text === undefined, { message: '文件夹没有内容', path: ['text'] }),
  'POST /api/projects/:projectId/upload': formData,
  'PATCH /api/files/:fileId': z.strictObject({ path: ProjectPathSchema }),
  'DELETE /api/files/:fileId': empty,
  'POST /api/projects/:projectId/files/from-attachment': z.strictObject({
    attachmentId: id(),
    path: ProjectPathSchema,
    overwrite: z.boolean().optional(),
  }),
  'GET /api/projects/:projectId/search': z.strictObject({ q: z.string().min(2).max(200), caseSensitive: flag.optional() }),
  'GET /api/projects/:projectId/quotes': z.strictObject({ fileId: qId().optional() }),

  // ---------- comments ----------
  'GET /api/projects/:projectId/threads': z.strictObject({ status: z.enum(['open', 'resolved', 'all']).optional(), fileId: qId().optional() }),
  'POST /api/projects/:projectId/threads': CreateThreadSchema,
  'POST /api/threads/:threadId/messages': z.strictObject({ body: messageBody.refine(b => b.trim() !== '', '回复不能为空'), clientNonce }),
  'PATCH /api/threads/:threadId': z.strictObject({ resolved: z.boolean().optional(), anchor: AnchorInputSchema.optional() }),
  'DELETE /api/threads/:threadId': empty,
  'POST /api/threads/:threadId/promote': z.strictObject({ topicId: id().optional(), note: messageBody.optional() }),

  // ---------- compile ----------
  'POST /api/projects/:projectId/compile': z.strictObject({ mode: z.enum(['chain', 'fast', 'full']).optional(), force: z.boolean().optional() }),
  'POST /api/projects/:projectId/compile/stop': empty,
  'GET /api/projects/:projectId/compile': empty,
  'GET /api/projects/:projectId/builds': z.strictObject({ limit: qInt(1, 50).optional() }),
  'GET /api/projects/:projectId/builds/:buildId/synctex/code': z.strictObject({ fileId: qId(), line: qInt(1), column: qInt(0).optional() }),
  'GET /api/projects/:projectId/builds/:buildId/synctex/pdf': z.strictObject({
    page: qInt(1),
    h: z.coerce.number().finite(),
    v: z.coerce.number().finite(),
  }),
  'POST /api/projects/:projectId/compile/clear-cache': empty,

  // ---------- history ----------
  'GET /api/projects/:projectId/history': z.strictObject({
    before: z.string().regex(/^\d{1,16}:[0-9a-f]{40}$/, "游标格式应为 '<createdAt>:<sha>'").optional(),
    limit: qInt(1, 100).optional(),
    labeled: flag.optional(),
  }),
  'GET /api/projects/:projectId/history/diff': z.strictObject({ from: shaRef, to: shaRef, path: ProjectPathSchema.optional() }),
  'GET /api/projects/:projectId/history/tree': z.strictObject({ sha: shaRef }),
  'GET /api/projects/:projectId/history/commits/:sha': empty,
  'POST /api/projects/:projectId/history/snapshot': z.strictObject({ label: z.string().trim().min(1).max(100).optional() }),
  'POST /api/projects/:projectId/history/restore': z.strictObject({ sha: shaRef, paths: z.array(ProjectPathSchema).min(1).max(10_000).optional() }),
  'PUT /api/projects/:projectId/history/labels/:sha': z.strictObject({ label: z.string().trim().min(1).max(100).nullable() }),
};
