// WP9 entry (ARCH §8.4): the PDF pane and compile UI. Fixed exports — PdfPane, CompileButton,
// AdminCompilePanel, registerPdfIntegrations — checked against PdfModule in app/contracts.ts by the router.
//
// Loading this module installs the compile event handlers (SSE → qk.compile, qk.project) and, when the
// browser is idle, fetches the PDF.js chunk, which this module does not contain (viewer/load.ts): a hover
// prefetch on a channel page that imports this module thereby prefetches the viewer too (ARCH §8.13).
// Nothing here pulls in CodeMirror: registerPdfIntegrations() loads the editor's @codemirror/state and
// @codemirror/view for the editor extensions (editor/cm.ts), and only it does.

import type { CompileMode } from '@labtex/shared';
import { registerBusImpl } from '../../app/registry.ts';
import { installCompileEvents } from './compile/data.ts';
import { requestCompile } from './compile/request.ts';
import { activeWorkspace } from './compile/workspace.ts';
import { registerEditorIntegrations } from './editor/register.ts';
import { syncToPdf } from './synctex.ts';
import { AdminCompilePanel } from './ui/AdminCompilePanel.tsx';
import { CompileButton } from './ui/CompileButton.tsx';
import { PdfPane } from './ui/PdfPane.tsx';
import { prefetchViewerWhenIdle, preloadViewer } from './viewer/load.ts';

export { AdminCompilePanel, CompileButton, PdfPane };

installCompileEvents();
if (import.meta.env.MODE !== 'test') prefetchViewerWhenIdle();

/**
 * Registers what WP9 adds to the editor (ARCH §8.4, §8.6): the EditorBus methods requestCompile and
 * showInPdf, right away, and the compile shortcuts and the compile-error markers once their CodeMirror is
 * loaded (editor/register.ts). The returned promise resolves when those two are registered and never
 * rejects; the router waits for it before the workspace mounts, so an editor has the shortcuts from its
 * first build (`PdfModule.registerPdfIntegrations(): Promise<void>`). Idempotent. Also starts loading the
 * PDF viewer and its worker right away.
 */
export function registerPdfIntegrations(): Promise<void> {
  registerBusImpl('requestCompile', (mode?: CompileMode) => {
    const ws = activeWorkspace();
    if (ws) void requestCompile(ws.projectId, ws.collab, { mode: mode ?? 'chain' });
  });
  registerBusImpl('showInPdf', (fileId: number, line: number, column: number) => {
    const ws = activeWorkspace();
    if (ws) void syncToPdf(ws.projectId, fileId, line, column);
  });
  if (import.meta.env.MODE !== 'test') preloadViewer();
  return registerEditorIntegrations();
}
