// The editor extensions of the PDF feature (ARCH §8.4 registerEditorExtension, §8.6): the compile
// shortcuts and the compile-error markers.
//
// Both are built on CodeMirror, which the PDF chunk must not contain (cm.ts), so registering them first
// loads @codemirror/state and @codemirror/view; on a project page those are on their way already (cm.ts).
// registerPdfIntegrations() returns this promise, and the router waits for every integration before it
// mounts the workspace (app/router.tsx loadIntegrations: ProjectPage awaits it). So both extensions are in
// the editor's first build: from the first moment the text is editable, Mod-Enter compiles instead of
// reaching CodeMirror's insertBlankLine, and Mod-s never opens the browser's "save page".

import type { EditorExtensionFactory } from '../../../app/contracts.ts';
import { getEditorExtensions, registerEditorExtension } from '../../../app/registry.ts';
import { loadCmCore, type CmCore } from './cm.ts';
import { compileKeymap } from './keymap.ts';
import { compileLint } from './lint.ts';

export const KEYMAP_EXTENSION_ID = 'pdf.compile-keymap';
export const LINT_EXTENSION_ID = 'pdf.compile-lint';

/**
 * A registration function for the two extensions on the CodeMirror `load` returns. The factories are
 * built once; every call (re-)registers the ones the registry does not hold yet and resolves when they are
 * in. It never rejects: a failed load is logged and tried again by the next call.
 */
export function editorIntegrations(load: () => Promise<CmCore>): () => Promise<void> {
  let factories: Promise<ReadonlyMap<string, EditorExtensionFactory>> | null = null;
  return async () => {
    factories ??= load().then(
      cm => new Map([[KEYMAP_EXTENSION_ID, compileKeymap(cm)], [LINT_EXTENSION_ID, compileLint(cm)]]),
      (err: unknown) => {
        factories = null;   // a chunk gone after a deploy, say: the next call loads again
        throw err;
      },
    );
    let loaded: ReadonlyMap<string, EditorExtensionFactory>;
    try {
      loaded = await factories;
    } catch (err) {
      console.error('[pdf] could not load CodeMirror for the compile shortcuts and markers', err);
      return;
    }
    for (const [id, factory] of loaded) {
      // Registering again would make every editor rebuild its registry extensions for nothing.
      if (getEditorExtensions().find(e => e.id === id)?.factory !== factory) registerEditorExtension(id, factory);
    }
  };
}

/** Registers the compile keymap and the compile-error markers into every editor; idempotent. */
export const registerEditorIntegrations: () => Promise<void> = editorIntegrations(loadCmCore);
