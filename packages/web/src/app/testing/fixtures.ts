// Small builders for web tests: domain objects with sensible defaults and a JSON fetch stub.

import { DEFAULT_EDITOR_PREFS, type Channel, type Me, type PublicSettings, type UserSummary } from '@labtex/shared';
import { vi } from 'vitest';

export function userSummary(id: number, displayName: string, over: Partial<UserSummary> = {}): UserSummary {
  return {
    id, username: `u${id}`, displayName, colorIndex: ((id - 1) % 8) as UserSummary['colorIndex'], siteRole: 'member',
    disabled: false, online: false, lastSeenAt: null, ...over,
  };
}

export function me(id = 1, displayName = 'Alice', over: Partial<Me> = {}): Me {
  return { ...userSummary(id, displayName), email: null, editorPrefs: { ...DEFAULT_EDITOR_PREFS }, mustChangePassword: false, ...over };
}

export function publicSettings(over: Partial<PublicSettings> = {}): PublicSettings {
  return {
    site: { groupName: '张老师课题组' },
    limits: {
      maxUploadMb: 50, maxTextFileMb: 4, maxProjectMb: 500, maxImportFiles: 2000, maxCollaboratorsPerProject: 0,
      editorsCanInvite: true, membersCanCreateChannels: true, inviteMaxHours: 720,
    },
    editor: { recentEditWindowMin: 10, activeThresholdMs: 60_000 },
    compile: {
      autoIdleMs: 2500, fastTimeoutMs: 20_000, fullTimeoutMs: 120_000, allowFullShellEscape: false, maxProjectTimeoutMs: 600_000,
      allowedCompilers: ['pdflatex', 'xelatex', 'lualatex'], defaultCompiler: 'pdflatex', memoize: true,
    },
    engineImpl: 'tectonic-0.17',
    ...over,
  } as PublicSettings;
}

export function channel(id: number, name: string, over: Partial<Channel> = {}): Channel {
  return {
    id, slug: `c${id}`, name, description: '', visibility: 'public', position: id, archived: false, myRole: 'member',
    notify: 'mentions', unread: 0, mentions: 0, liveProjectIds: [], generalTopicId: id * 100, lastMessageAt: null,
    memberCount: 3, recentTopics: [], ...over,
  };
}

/** Stubs global fetch with a router of `METHOD path` → JSON body (status 200) or [status, body]. */
export function stubJsonFetch(routes: Record<string, unknown | [number, unknown]>) {
  const calls: string[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`;
    calls.push(key);
    if (!(key in routes)) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }), { status: 404 });
    const v = routes[key];
    const [status, body] = Array.isArray(v) && typeof v[0] === 'number' && v.length === 2 ? (v as [number, unknown]) : [200, v];
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}
