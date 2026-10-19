// Compile shortcuts (DESIGN §6.3, §4.12): Mod-Enter, Mod-s and Ctrl-. compile (chain); Shift-Mod-Enter
// compiles the preview only. Inside the editor through the CodeMirror keymap, outside it through
// compileModeForKey. The tests hand the keymap the editor's CodeMirror the way cm.ts loads it.

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus, EditorExtContext, FileHandle } from '../../../app/contracts.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { activeWorkspace, resetWorkspacesForTests } from '../compile/workspace.ts';
import { resetPdfStoreForTests } from '../store.ts';
import { job, PROJECT_ID } from '../test-fixtures.ts';
import { loadCmCore } from './cm.ts';
import { compileKeymap, compileModeForKey } from './keymap.ts';

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) => ({
  key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods,
});

describe('compileModeForKey', () => {
  it('maps the shortcuts on Windows and Linux', () => {
    expect(compileModeForKey(key('Enter', { ctrlKey: true }), false, false)).toBe('chain');
    expect(compileModeForKey(key('s', { ctrlKey: true }), false, false)).toBe('chain');
    expect(compileModeForKey(key('.', { ctrlKey: true }), false, false)).toBe('chain');
    expect(compileModeForKey(key('Enter', { ctrlKey: true, shiftKey: true }), false, false)).toBe('fast');
    expect(compileModeForKey(key('Enter', { metaKey: true }), false, false)).toBeNull();
    expect(compileModeForKey(key('Enter'), false, false)).toBeNull();
    expect(compileModeForKey(key('Enter', { ctrlKey: true, altKey: true }), false, false)).toBeNull();
  });

  it('maps the shortcuts on macOS (⌘, but Ctrl+. stays Ctrl)', () => {
    expect(compileModeForKey(key('Enter', { metaKey: true }), false, true)).toBe('chain');
    expect(compileModeForKey(key('S', { metaKey: true }), false, true)).toBe('chain');
    expect(compileModeForKey(key('Enter', { metaKey: true, shiftKey: true }), false, true)).toBe('fast');
    expect(compileModeForKey(key('.', { ctrlKey: true }), false, true)).toBe('chain');
    expect(compileModeForKey(key('Enter', { ctrlKey: true }), false, true)).toBeNull();
  });

  it('only takes Mod-s from text fields, where Mod-Enter may mean "send"', () => {
    expect(compileModeForKey(key('s', { ctrlKey: true }), true, false)).toBe('chain');
    expect(compileModeForKey(key('Enter', { ctrlKey: true }), true, false)).toBeNull();
    expect(compileModeForKey(key('.', { ctrlKey: true }), true, false)).toBeNull();
  });
});

describe('the editor keymap', () => {
  let view: EditorView | null = null;
  let posts: unknown[];

  beforeEach(() => {
    resetPdfStoreForTests();
    resetWorkspacesForTests();
    posts = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ status: 'queued', job: job({ state: 'queued' }) }), { status: 200 });
      }),
    );
  });
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.unstubAllGlobals();
  });

  async function mount() {
    const collab = new FakeCollabSession(PROJECT_ID);
    const ctx: EditorExtContext = {
      projectId: PROJECT_ID, fileId: 101, file: {} as FileHandle, role: 'editor', bus: {} as EditorBus, collab,
    };
    const extension = compileKeymap(await loadCmCore())(ctx);
    view = new EditorView({ state: EditorState.create({ doc: '\\section{A}', extensions: [extension] }), parent: document.body });
    return { collab };
  }

  it('compiles from the editor and handles the key (no browser "save page")', async () => {
    const { collab } = await mount();
    const synced = vi.spyOn(collab, 'waitForSynced');
    const ev = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
    view!.contentDOM.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(posts).toEqual([{ mode: 'chain' }]));
    expect(synced).toHaveBeenCalledWith(1000);
  });

  it('compiles the preview only with Shift-Mod-Enter', async () => {
    await mount();
    view!.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(posts).toEqual([{ mode: 'fast' }]));
  });

  it('registers its workspace for the EditorBus methods while the editor lives', async () => {
    const { collab } = await mount();
    expect(activeWorkspace()).toMatchObject({ projectId: PROJECT_ID, collab });
    view!.destroy();
    view = null;
    expect(activeWorkspace()).toBeNull();
  });
});
