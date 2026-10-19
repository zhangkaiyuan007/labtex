// Compile shortcuts (DESIGN §6.3, §4.12; ARCH §8.6), registered into every editor through
// registerEditorExtension (register.ts): Mod-Enter, Mod-s and Ctrl-. compile (preview, then the full
// build); Shift-Mod-Enter compiles the preview only. Forward SyncTeX deliberately has no default key
// (Mod-Alt-ArrowRight is "next tab" in Chrome on macOS); it lives on the capsule between editor and PDF.
//
// The extension also registers the workspace (project + CollabSession) for the EditorBus methods, so
// `bus.requestCompile()` works even when the PDF pane is hidden. Outside the editor the same keys are
// handled by the PDF pane (compileModeForKey + a window listener, PdfPane.tsx).
//
// CodeMirror comes in as an argument (cm.ts): this module is part of the PDF chunk, which must not
// contain any of it.

import type { Extension } from '@codemirror/state';
import type { CompileMode } from '@labtex/shared';
import type { EditorExtContext, EditorExtensionFactory } from '../../../app/contracts.ts';
import { isMacPlatform } from '../../../app/ui/index.ts';
import { requestCompile } from '../compile/request.ts';
import { registerWorkspace } from '../compile/workspace.ts';
import type { CmCore } from './cm.ts';

/** The factory of the keymap extension, built on the editor's CodeMirror. */
export function compileKeymap({ Prec, keymap, ViewPlugin }: CmCore): EditorExtensionFactory {
  return (ctx: EditorExtContext): Extension => {
    const compile = (mode: CompileMode) => () => {
      void requestCompile(ctx.projectId, ctx.collab, { mode });
      return true;
    };
    return [
      Prec.high(
        keymap.of([
          { key: 'Mod-Enter', run: compile('chain'), preventDefault: true },
          { key: 'Mod-s', run: compile('chain'), preventDefault: true },
          { key: 'Ctrl-.', run: compile('chain'), preventDefault: true },
          { key: 'Shift-Mod-Enter', run: compile('fast'), preventDefault: true },
        ]),
      ),
      ViewPlugin.define(() => {
        const unregister = registerWorkspace({ projectId: ctx.projectId, collab: ctx.collab, bus: ctx.bus });
        return { destroy: unregister };
      }),
    ];
  };
}

/**
 * The compile shortcut a keydown outside the editor stands for, or null. `editable` tells whether the
 * event target takes text input (a text field, the chat composer): there Mod-Enter may mean "send" and
 * Ctrl-. is a character, so only Mod-s — which would otherwise open the browser's "save page" — counts.
 */
export function compileModeForKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>, editable: boolean, mac: boolean = isMacPlatform()): CompileMode | null {
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (e.altKey) return null;
  if (mod && !e.shiftKey && (e.key === 's' || e.key === 'S')) return 'chain';
  if (editable) return null;
  if (mod && e.key === 'Enter') return e.shiftKey ? 'fast' : 'chain';
  if (e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === '.') return 'chain';
  return null;
}
