// The fixed exports of features/*/index.ts (ARCH §2.2 rule 1, §8.4): every feature entry exports exactly
// the names of its module interface in app/contracts.ts, with the right kind of value, and the three
// integration registrations run side by side, as router.tsx loadIntegrations() runs them. Each feature's
// own behaviour is tested next to its code; this file only pins the seams the router composes.

import { beforeEach, describe, expect, it } from 'vitest';
import * as auth from '../features/auth/index.ts';
import * as channels from '../features/channels/index.ts';
import * as comments from '../features/comments/index.ts';
import * as editor from '../features/editor/index.ts';
import * as history from '../features/history/index.ts';
import * as pdf from '../features/pdf/index.ts';
import * as projects from '../features/projects/index.ts';
import type { AuthModule, ChannelsModule, CommentsModule, EditorModule, HistoryModule, PdfModule, ProjectsModule } from './contracts.ts';
import { getBusImpl, getEditorExtensions, resetRegistryForTests } from './registry.ts';

// Compile time: each feature module satisfies its contract (the router checks the same at its imports).
const modules: [AuthModule, ChannelsModule, ProjectsModule, EditorModule, CommentsModule, PdfModule, HistoryModule] = [
  auth, channels, projects, editor, comments, pdf, history,
];

/** The fixed exports per module: components (rendered by the router or another feature) and functions. */
const FIXED: Record<string, { module: object; components: string[]; functions: string[] }> = {
  auth: {
    module: auth,
    components: ['AdminPage', 'InviteDialog', 'InviteLinkSection', 'InvitePage', 'LoginPage', 'SettingsPage'],
    functions: [],
  },
  channels: {
    module: channels,
    components: ['AnchorQuoteCard', 'ChannelLayout', 'ChannelSidebar', 'HomePage', 'ProjectChatPanel', 'QuickSwitcher', 'TopicPage'],
    functions: ['registerChannelsIntegrations'],
  },
  projects: {
    module: projects,
    components: ['FileTreePanel', 'NewProjectDialog', 'ProjectListPage', 'ProjectPage', 'ProjectSearchPanel', 'ProjectSettingsDialog', 'ShareDialog'],
    functions: ['createCollabSession'],
  },
  editor: { module: editor, components: ['EditorPane', 'OutlinePanel'], functions: ['createEditorBus'] },
  comments: { module: comments, components: ['ReviewPanel'], functions: ['registerCommentsIntegrations'] },
  pdf: { module: pdf, components: ['AdminCompilePanel', 'CompileButton', 'PdfPane'], functions: ['registerPdfIntegrations'] },
  history: { module: history, components: ['HistoryPage'], functions: [] },
};

/** A function component, or one of React's wrapper objects (memo, forwardRef, lazy). */
function isComponent(v: unknown): boolean {
  return typeof v === 'function' || (typeof v === 'object' && v !== null && typeof (v as { $$typeof?: unknown }).$$typeof === 'symbol');
}

beforeEach(() => resetRegistryForTests());

describe('feature modules (ARCH §8.4)', () => {
  it('cover all seven features', () => {
    expect(modules).toHaveLength(7);
    expect(Object.keys(FIXED)).toHaveLength(7);
  });

  for (const [name, { module, components, functions }] of Object.entries(FIXED)) {
    it(`${name} exports exactly its fixed names`, () => {
      expect(Object.keys(module).sort()).toEqual([...components, ...functions].sort());
      const values = module as Record<string, unknown>;
      for (const c of components) expect(isComponent(values[c]), `${name}.${c} is a component`).toBe(true);
      for (const f of functions) expect(typeof values[f], `${name}.${f} is a function`).toBe('function');
    });
  }

  it('the three integrations register side by side, and PDF reports when its editor parts are in', async () => {
    channels.registerChannelsIntegrations();
    comments.registerCommentsIntegrations();
    const pdfDone = pdf.registerPdfIntegrations();
    expect(pdfDone).toBeInstanceOf(Promise);
    await pdfDone;

    // Registering again (the router may race a second workspace mount) adds nothing.
    const ids = getEditorExtensions().map(e => e.id);
    channels.registerChannelsIntegrations();
    comments.registerCommentsIntegrations();
    await pdf.registerPdfIntegrations();
    expect(getEditorExtensions().map(e => e.id)).toEqual(ids);

    expect(ids).toEqual(expect.arrayContaining(['pdf.compile-keymap', 'pdf.compile-lint']));
    expect(new Set(ids).size).toBe(ids.length);
    expect(typeof getBusImpl('requestCompile')).toBe('function');
    expect(typeof getBusImpl('showInPdf')).toBe('function');
  });
});
