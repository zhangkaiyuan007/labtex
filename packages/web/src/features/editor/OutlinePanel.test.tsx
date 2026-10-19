import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBusImpl, resetRegistryForTests } from '../../app/registry.ts';
import { resetSessionForTests } from '../../app/stores/session.ts';
import { T } from '../../app/testids.ts';
import { useEditorStore } from './store.ts';
import { BOB, CAROL, setupWorkspace, type Workspace } from './testing/workspace.tsx';

vi.mock('./spelling/default-client.ts', () => ({ spellClient: () => ({}) }));

// main.tex: sections at lines 3, 5, 10; \input{chapters/ch2} at line 8. ch2.tex has sections at 1 and 3.
const MAIN = [
  '\\documentclass{article}',   // 1
  '\\begin{document}',          // 2
  '\\section{Intro}',           // 3
  'Text.',                      // 4
  '\\section{Method}',          // 5
  '\\subsection{Data}',         // 6
  'More.',                      // 7
  '\\input{chapters/ch2}',      // 8
  'Tail.',                      // 9
  '\\section*{Notes}',          // 10
  '\\end{document}',            // 11
].join('\n');
const CH2 = ['\\section{Second}', 'x', '\\section{Third}'].join('\n');

let ws: Workspace | null = null;
beforeEach(() => {
  localStorage.clear();
  resetRegistryForTests();
});
afterEach(() => {
  ws?.destroy();
  ws = null;
  resetSessionForTests();
  useEditorStore.getState().reset(null);
});

async function ready(w: Workspace) {
  await waitFor(() => expect(screen.getByTestId(T.outlineItem(3))).toBeTruthy(), { timeout: 2000 });
  return w;
}

const section = (line: number) => ({ number: null, title: 's', level: 4, line });

describe('OutlinePanel', () => {
  it('lists headings with their numbers and the include line, nested by level', async () => {
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN, 'chapters/ch2.tex': CH2 } }));
    // The numbers count the whole document: they come once ch2.tex (included before Notes) has been read.
    await waitFor(() => expect(screen.getByTestId(T.outlineItem(3)).textContent).toBe('1Intro'));
    const rows = [3, 5, 6, 8, 10].map(line => screen.getByTestId(T.outlineItem(line)).textContent);
    expect(rows).toEqual(['1Intro', '2Method', '2.1Data', 'chapters/ch2.tex', 'Notes']);
    // Data is nested under Method; collapsing Method hides it.
    act(() => fireEvent.click(screen.getByRole('button', { name: '折叠 2 Method' })));
    expect(screen.queryByTestId(T.outlineItem(6))).toBeNull();
  });

  it('puts avatars only on the sections of people in this file, even when line numbers coincide', async () => {
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN, 'chapters/ch2.tex': CH2 } }));
    act(() => {
      ws!.collab.addPeer(BOB, { fileId: 1, section: section(5), mode: 'editing' });
      // Carol is at line 3 of ch2.tex: same number as Intro's line, other file → only the \input row.
      ws!.collab.addPeer(CAROL, { fileId: 2, section: section(3), mode: 'editing' });
    });
    await waitFor(() => expect(screen.queryByTestId(T.outlineAvatar(5, BOB.id))).not.toBeNull());
    expect(screen.queryByTestId(T.outlineAvatar(3, CAROL.id))).toBeNull();
    expect(screen.queryByTestId(T.outlineAvatar(8, CAROL.id))).not.toBeNull();
  });

  it('collects the avatars of a collapsed section on its parent', async () => {
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN } }));
    act(() => void ws!.collab.addPeer(BOB, { fileId: 1, section: section(6) }));
    await waitFor(() => expect(screen.queryByTestId(T.outlineAvatar(6, BOB.id))).not.toBeNull());
    act(() => fireEvent.click(screen.getByRole('button', { name: '折叠 2 Method' })));
    expect(screen.queryByTestId(T.outlineAvatar(5, BOB.id))).not.toBeNull();
  });

  it('jumps on click, shows in the PDF on double click, opens the included file, follows on avatar click', async () => {
    const show = vi.fn();
    registerBusImpl('showInPdf', show);
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN, 'chapters/ch2.tex': CH2 } }));
    act(() => fireEvent.click(screen.getByTestId(T.outlineItem(5))));
    expect(ws.bus.getCursor()).toEqual({ fileId: 1, line: 5, column: 0 });
    await waitFor(() => expect(screen.getByTestId(T.outlineItem(5)).getAttribute('aria-current')).toBe('location'));
    act(() => fireEvent.doubleClick(screen.getByTestId(T.outlineItem(10))));
    expect(show).toHaveBeenCalledWith(1, 10, 0);

    act(() => void ws!.collab.addPeer(BOB, { fileId: 1, section: section(3) }));
    const avatar = await screen.findByTestId(T.outlineAvatar(3, BOB.id));
    act(() => fireEvent.click(avatar));
    expect(ws.collab.presence.awareness.getLocalState()).toMatchObject({ following: BOB.id });

    act(() => fireEvent.click(screen.getByTestId(T.outlineItem(8))));
    await waitFor(() => expect(useEditorStore.getState().currentFileId).toBe(2));
  });

  it('shows an empty, busy body for a file not parsed yet: no "no headings", no ⚠', async () => {
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN, 'chapters/ch2.tex': CH2 } }));
    act(() => useEditorStore.getState().setOutline({ fileId: 2, items: [], partial: false, pending: true }));
    const body = screen.getByRole('region', { name: '大纲' }).querySelector('.lt-outline-body')!;
    expect(body.getAttribute('aria-busy')).toBe('true');
    expect(body.textContent).toBe('');
    expect(screen.queryByRole('img', { name: '大纲可能不完整' })).toBeNull();
    // A partial parse does warn.
    act(() => useEditorStore.getState().setOutline({ fileId: 2, items: [], partial: true }));
    expect(screen.getByRole('img', { name: '大纲可能不完整' })).toBeTruthy();
    expect(screen.getByText('这个文件里没有节标题')).toBeTruthy();
  });

  it('is dimmed for a file without an outline', async () => {
    ws = await ready(setupWorkspace({ files: { 'main.tex': MAIN, 'refs.bib': '@book{b,}' } }));
    act(() => ws!.bus.openFile(2));
    await waitFor(() => expect(screen.getByText('只有 .tex 文件有大纲')).toBeTruthy());
    const body = screen.getByRole('region', { name: '大纲' }).querySelector('.lt-outline-body')!;
    expect(body.hasAttribute('data-unavailable')).toBe(true);
    expect(within(body as HTMLElement).queryAllByRole('button')).toHaveLength(0);
  });
});
