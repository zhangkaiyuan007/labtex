// Test helper: a workspace around EditorPane and OutlinePanel the way ProjectPage (WP3) will provide it — a
// FakeCollabSession, a bus from createEditorBus(), the project detail in the query cache, the signed-in user
// and public settings in the session store, and a memory location for `?follow=` / `?file=`.

import { EditorView } from '@codemirror/view';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { DEFAULT_EDITOR_PREFS, type EditorPrefs, type FileEntry, type Me, type ProjectDetail, type ProjectRole } from '@labtex/shared';
import { render, type RenderResult } from '@testing-library/react';
import { vi } from 'vitest';
import type { ReactNode } from 'react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { CollabSessionContext, EditorBusContext } from '../../../app/contexts.ts';
import type { EditorBus } from '../../../app/contracts.ts';
import { createQueryClient, qk } from '../../../app/query.ts';
import { useSession } from '../../../app/stores/session.ts';
import { me as makeMe, publicSettings, userSummary } from '../../../app/testing/fixtures.ts';
import { FakeCollabSession, type FakeUser } from '../../../app/testing/FakeCollabSession.ts';
import { clearToasts, Toaster } from '../../../app/ui/index.ts';
import { createEditorBus } from '../bus.ts';
import { EditorPane } from '../EditorPane.tsx';
import { OutlinePanel } from '../OutlinePanel.tsx';

export const ALICE: FakeUser = { id: 1, name: 'Alice', colorIndex: 0 };
export const BOB: FakeUser = { id: 2, name: 'Bob', colorIndex: 1 };
export const CAROL: FakeUser = { id: 3, name: 'Carol', colorIndex: 2 };

export interface WorkspaceOptions {
  projectId?: number;
  /** path → initial text; ids are 1, 2, … in this order. */
  files: Record<string, string>;
  mainPath?: string;
  role?: ProjectRole;
  /** FileHandle.readOnly (defaults to the role lacking file.write). */
  readOnly?: boolean;
  prefs?: Partial<EditorPrefs>;
  spellLang?: 'en' | 'off';
  /** Initial URL, e.g. '/p/1?follow=2'. */
  url?: string;
  /** Render OutlinePanel next to EditorPane (default true). */
  outline?: boolean;
  /** Instead of the default panes. */
  children?: ReactNode;
  user?: FakeUser;
}

export interface Workspace {
  collab: FakeCollabSession;
  bus: EditorBus;
  me: Me;
  /** The query cache holding the project detail (a test changes the role or the files through it). */
  qc: QueryClient;
  result: RenderResult;
  fileId(path: string): number;
  /** The CodeMirror view of the pane (throws before it exists). */
  view(): EditorView;
  /** The editor's text as CodeMirror shows it. */
  text(): string;
  destroy(): void;
}

export function setupWorkspace(opts: WorkspaceOptions): Workspace {
  const projectId = opts.projectId ?? 1;
  const user = opts.user ?? ALICE;
  const role = opts.role ?? 'editor';
  const paths = Object.keys(opts.files);
  const entries: FileEntry[] = paths.map((path, i) => ({
    id: i + 1, path, kind: 'text', size: opts.files[path]!.length, contentHash: null, updatedAt: 0,
  }));
  const ids = new Map(entries.map(e => [e.path, e.id]));
  const readOnly = opts.readOnly ?? !(role === 'editor' || role === 'owner');
  const collab = new FakeCollabSession(projectId, {
    user,
    readOnly,
    files: Object.fromEntries(entries.map(e => [e.id, opts.files[e.path]!])),
  });
  const bus = createEditorBus();
  const me = makeMe(user.id, user.name, { colorIndex: user.colorIndex, editorPrefs: { ...DEFAULT_EDITOR_PREFS, ...opts.prefs } });
  const qc = createQueryClient();
  const detail: ProjectDetail = {
    id: projectId, name: 'Paper', channelId: 1, topicId: 1, myRole: role, ownerId: 1, createdAt: 0, lastActivityAt: 0,
    archived: false, deletedAt: null,
    settings: {
      compiler: 'pdflatex', mainFileId: ids.get(opts.mainPath ?? paths[0]!) ?? null, shellEscape: 'off', autoCompile: true,
      formatCache: true, fastPass: true, memoize: false, includeOnly: null, includeOnlyBy: null, compileTimeoutMs: null,
      spellLang: opts.spellLang ?? 'off', channelRole: 'editor',
    },
    files: entries,
    members: [],
  };
  qc.setQueryData(qk.project(projectId), detail);
  // GET /api/files/:id/raw, as the server answers it (the editor reads included files for the section
  // numbers across \input); everything else goes to whatever fetch the test has.
  const texts = new Map(entries.map(e => [e.id, opts.files[e.path]!]));
  const previousFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const m = /^\/api\/files\/(\d+)\/raw$/.exec(url);
    if (m && (!init?.method || init.method === 'GET')) {
      const text = texts.get(Number(m[1]));
      return Promise.resolve(text === undefined ? new Response('', { status: 404 }) : new Response(text, { status: 200 }));
    }
    return previousFetch(input, init);
  });
  useSession.setState({
    status: 'authenticated',
    verified: true,
    me,
    publicSettings: publicSettings(),
    users: new Map([ALICE, BOB, CAROL].map(u => [u.id, userSummary(u.id, u.name, { colorIndex: u.colorIndex })])),
  });
  const location = memoryLocation({ path: opts.url ?? `/p/${projectId}` });
  const result = render(
    <QueryClientProvider client={qc}>
      <Router hook={location.hook} searchHook={location.searchHook}>
        <CollabSessionContext.Provider value={collab}>
          <EditorBusContext.Provider value={bus}>
            {opts.children ?? (
              <>
                <EditorPane projectId={projectId} />
                {opts.outline !== false && <OutlinePanel projectId={projectId} />}
              </>
            )}
            <Toaster />
          </EditorBusContext.Provider>
        </CollabSessionContext.Provider>
      </Router>
    </QueryClientProvider>,
  );
  const view = () => {
    const el = result.container.querySelector<HTMLElement>('.cm-editor');
    const v = el ? EditorView.findFromDOM(el) : null;
    if (!v) throw new Error('no editor view yet');
    return v;
  };
  return {
    collab,
    bus,
    me,
    qc,
    result,
    fileId: path => {
      const id = ids.get(path);
      if (id === undefined) throw new Error(`no file ${path}`);
      return id;
    },
    view,
    text: () => view().state.doc.toString(),
    destroy: () => {
      result.unmount();
      collab.destroy();
      qc.clear();
      clearToasts();
      vi.stubGlobal('fetch', previousFetch);
    },
  };
}
