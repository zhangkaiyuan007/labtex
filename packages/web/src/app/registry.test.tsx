import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { EditorExtContext } from './contracts.ts';
import {
  getBusImpl,
  getEditorExtensions,
  getEditorMenuItems,
  getMenubarItems,
  getToolbarItems,
  groupMenubarItems,
  registerBusImpl,
  registerEditorExtension,
  registerEditorMenuItem,
  registerMenubarItem,
  registerToolbarItem,
  resetRegistryForTests,
  useMenubarItems,
  useToolbarItems,
} from './registry.ts';

afterEach(() => resetRegistryForTests());

const noop = () => {};
const run = (_ctx: EditorExtContext) => {};

describe('registry', () => {
  it('keeps editor extensions by id, the newest registration last', () => {
    registerEditorExtension('a', () => []);
    registerEditorExtension('b', () => []);
    const replaced = () => [];
    registerEditorExtension('a', replaced);
    expect(getEditorExtensions().map(e => e.id)).toEqual(['b', 'a']);
    expect(getEditorExtensions()[1]!.factory).toBe(replaced);
  });

  it('stores editor menu items', () => {
    registerEditorMenuItem({ id: 'send', label: '发到频道…', when: ({ hasSelection }) => hasSelection, run: noop });
    expect(getEditorMenuItems().map(i => i.label)).toEqual(['发到频道…']);
  });

  it('keeps toolbar items per slot, including pdf-toolbar-left', () => {
    const A = () => null;
    registerToolbarItem('pdf-toolbar-left', 'synctex', A);
    registerToolbarItem('left', 'x', A);
    expect(getToolbarItems('pdf-toolbar-left').map(i => i.id)).toEqual(['synctex']);
    expect(getToolbarItems('right')).toEqual([]);
    expect(() => registerToolbarItem('nowhere' as never, 'y', A)).toThrow(RangeError);
  });

  it('orders menubar items by group, then registration, and filters by when()', () => {
    registerMenubarItem('file', { id: 'upload', label: '上传', group: 1, run });
    registerMenubarItem('file', { id: 'settings', label: '论文设置', group: 3, run });
    registerMenubarItem('file', { id: 'new', label: '新建文件', group: 1, run, when: ({ role }) => role !== 'viewer' });
    registerMenubarItem('file', { id: 'history', label: '历史', group: 2, run });
    registerMenubarItem('edit', { id: 'undo', label: '撤销', group: 1, run });
    expect(getMenubarItems('file').map(i => i.id)).toEqual(['upload', 'new', 'history', 'settings']);
    expect(getMenubarItems('file', { role: 'viewer', hasSelection: false }).map(i => i.id)).toEqual(['upload', 'history', 'settings']);
    expect(groupMenubarItems(getMenubarItems('file')).map(g => g.map(i => i.id))).toEqual([['upload', 'new'], ['history'], ['settings']]);
    // The same id in two menus is two entries.
    registerMenubarItem('edit', { id: 'upload', label: 'x', group: 1, run });
    expect(getMenubarItems('file').map(i => i.id)).toContain('upload');
    expect(getMenubarItems('edit').map(i => i.id)).toEqual(['undo', 'upload']);
  });

  it('stores bus implementations', () => {
    expect(getBusImpl('requestCompile')).toBeUndefined();
    const fn = () => {};
    registerBusImpl('requestCompile', fn);
    expect(getBusImpl('requestCompile')).toBe(fn);
  });

  it('re-renders subscribed components when items are registered', () => {
    function Toolbar() {
      const items = useToolbarItems('pdf-toolbar-left');
      const menu = useMenubarItems('view');
      return (
        <div>
          {items.map(({ id, component: C }) => (
            <C key={id} projectId={5} />
          ))}
          <span data-testid="menu">{menu.map(m => m.label).join(',')}</span>
        </div>
      );
    }
    render(<Toolbar />);
    expect(screen.getByTestId('menu').textContent).toBe('');
    act(() => {
      registerToolbarItem('pdf-toolbar-left', 'zoom', ({ projectId }) => <button>zoom {projectId}</button>);
      registerMenubarItem('view', { id: 'layout', label: '布局选项', group: 1, run });
    });
    expect(screen.getByRole('button', { name: 'zoom 5' })).toBeTruthy();
    expect(screen.getByTestId('menu').textContent).toBe('布局选项');
  });
});
