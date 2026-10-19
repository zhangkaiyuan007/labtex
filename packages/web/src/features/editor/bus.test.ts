import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBusImpl, resetRegistryForTests } from '../../app/registry.ts';
import { createEditorBus, EditorBusImpl, type EditorPaneHandle } from './bus.ts';

afterEach(() => resetRegistryForTests());

function pane(over: Partial<EditorPaneHandle> = {}): EditorPaneHandle {
  return {
    openFile: vi.fn(),
    getCursor: () => ({ fileId: 3, line: 2, column: 1 }),
    getView: () => null,
    getSelection: () => null, sectionAt: () => null,
    ...over,
  };
}

describe('EditorBus', () => {
  it('is an EditorBusImpl that answers null before a pane attaches', () => {
    const bus = createEditorBus();
    expect(bus).toBeInstanceOf(EditorBusImpl);
    expect(bus.getCursor()).toBeNull();
    expect(bus.getSelection()).toBeNull();
    expect(bus.getView(1)).toBeNull();
  });

  it('keeps the last openFile until a pane attaches, then forwards calls directly', () => {
    const bus = new EditorBusImpl();
    bus.openFile(1);
    bus.openFile(7, { line: 12, flash: true });
    const p = pane();
    const detach = bus.attach(p);
    expect(p.openFile).toHaveBeenCalledTimes(1);
    expect(p.openFile).toHaveBeenCalledWith(7, { line: 12, flash: true });
    bus.openFile(8);
    expect(p.openFile).toHaveBeenLastCalledWith(8, undefined);
    expect(bus.getCursor()).toEqual({ fileId: 3, line: 2, column: 1 });
    detach();
    expect(bus.getCursor()).toBeNull();
  });

  it('a stale detach does not drop the newer pane', () => {
    const bus = new EditorBusImpl();
    const detachOld = bus.attach(pane());
    bus.attach(pane({ getCursor: () => ({ fileId: 9, line: 1, column: 0 }) }));
    detachOld();
    expect(bus.getCursor()?.fileId).toBe(9);
  });

  it('reports cursor changes once per distinct position', () => {
    const bus = new EditorBusImpl();
    const seen: number[] = [];
    const off = bus.onCursor(c => seen.push(c.line));
    bus.emitCursor({ fileId: 1, line: 1, column: 0, section: null });
    bus.emitCursor({ fileId: 1, line: 1, column: 0, section: null });
    bus.emitCursor({ fileId: 1, line: 2, column: 0, section: null });
    off();
    bus.emitCursor({ fileId: 1, line: 3, column: 0, section: null });
    expect(seen).toEqual([1, 2]);
  });

  it('compares the section by what it says: a rebuilt outline, or text typed above it, is no change', () => {
    const bus = new EditorBusImpl();
    const seen: (string | undefined)[] = [];
    bus.onCursor(c => seen.push(c.section?.title));
    const intro = { title: 'Intro', number: '1', level: 4, line: 3, from: 40, includePath: null };
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: intro });
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: { ...intro } });
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: { ...intro, from: 52 } });
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: { ...intro, title: 'Introduction' } });
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: { ...intro, title: 'Introduction', number: '2' } });
    bus.emitCursor({ fileId: 1, line: 4, column: 2, section: null });
    expect(seen).toEqual(['Intro', 'Introduction', 'Introduction', undefined]);
  });

  it('forwards requestCompile and showInPdf to the implementations WP9 registers', () => {
    const bus = createEditorBus();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    bus.requestCompile('fast');
    expect(warn).toHaveBeenCalledOnce();
    const compile = vi.fn();
    const show = vi.fn();
    registerBusImpl('requestCompile', compile);
    registerBusImpl('showInPdf', show);
    bus.requestCompile();
    bus.requestCompile('fast');
    bus.showInPdf(4, 10, 2);
    expect(compile.mock.calls).toEqual([[undefined], ['fast']]);
    expect(show).toHaveBeenCalledWith(4, 10, 2);
    warn.mockRestore();
  });
});
