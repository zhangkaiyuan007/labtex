import { fireEvent, render, screen } from '@testing-library/react';
import { Download } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './Button.tsx';
import { Menu, type MenuEntry } from './Menu.tsx';

function items(onSelect: (id: string) => void): MenuEntry[] {
  return [
    { type: 'label', label: '下载' },
    { id: 'pdf', label: '下载 PDF', icon: <Download />, shortcut: 'Mod+S', onSelect: () => onSelect('pdf') },
    { id: 'zip', label: '下载源码', disabled: true, onSelect: () => onSelect('zip') },
    { type: 'separator' },
    { id: 'auto', label: '自动编译', checked: true, onSelect: () => onSelect('auto') },
    { id: 'delete', label: '删除', danger: true, onSelect: () => onSelect('delete') },
  ];
}

describe('Menu', () => {
  it('opens from its trigger and renders items, separators, labels, shortcuts and checks', () => {
    render(
      <Menu items={items(() => {})} label="论文">
        <Button>菜单</Button>
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: '菜单' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: '论文' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id);
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    expect(screen.getByRole('menuitemcheckbox', { name: '自动编译' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('separator')).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /下载源码/ }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitem', { name: /删除/ }).hasAttribute('data-danger')).toBe(true);
    expect(menu.querySelector('.lt-menu-shortcut')!.textContent).not.toBe('');
  });

  it('keyboard: ↓ opens on the first item, arrows skip disabled ones, Enter chooses and returns focus', () => {
    const chosen = vi.fn();
    render(
      <Menu items={items(chosen)}>
        <Button>菜单</Button>
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: '菜单' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu');
    const active = () => menu.querySelector('[data-active]')?.textContent;
    expect(active()).toContain('下载 PDF');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(active()).toContain('自动编译');           // 下载源码 is disabled
    fireEvent.keyDown(menu, { key: 'End' });
    expect(active()).toContain('删除');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(active()).toContain('下载 PDF');           // wraps
    fireEvent.keyDown(menu, { key: '删' });             // typeahead
    expect(active()).toContain('删除');
    fireEvent.keyDown(menu.querySelector('[data-active]')!, { key: 'Enter' });
    expect(chosen).toHaveBeenCalledWith('delete');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('↑ opens on the last item; Escape closes and refocuses the trigger', () => {
    render(
      <Menu items={items(() => {})}>
        <Button>菜单</Button>
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: '菜单' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(screen.getByRole('menu').querySelector('[data-active]')!.textContent).toContain('删除');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on an outside press and ignores clicks on disabled items', () => {
    const chosen = vi.fn();
    render(
      <>
        <Menu items={items(chosen)}>
          <Button>菜单</Button>
        </Menu>
        <p>outside</p>
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /下载源码/ }));
    expect(chosen).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByText('outside'));
    expect(screen.getByRole('button', { name: '菜单' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('works controlled against a point (context menu)', () => {
    const onOpenChange = vi.fn();
    const chosen = vi.fn();
    const anchor = { getBoundingClientRect: () => ({ x: 10, y: 20, width: 0, height: 0, top: 20, left: 10, right: 10, bottom: 20 }) };
    render(<Menu open anchor={anchor} onOpenChange={onOpenChange} items={items(chosen)} label="拼写建议" />);
    fireEvent.click(screen.getByRole('menuitem', { name: /下载 PDF/ }));
    expect(chosen).toHaveBeenCalledWith('pdf');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('two-line items, labelled groups, and the trigger as the default name', () => {
    render(
      <Menu
        items={[
          { type: 'label', label: '论文权限' },
          { id: 'editor', label: '编辑者', description: '可以修改文件和编译', onSelect: () => {} },
          { id: 'viewer', label: '查看者', description: '只能阅读', onSelect: () => {} },
          { type: 'separator' },
          { id: 'remove', label: '移出', danger: true, onSelect: () => {} },
        ]}
      >
        <Button>角色</Button>
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: '角色' });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: '角色' });            // aria-labelledby → the trigger
    expect(menu.getAttribute('aria-labelledby')).toBe(trigger.id);
    const group = screen.getByRole('group', { name: '论文权限' });
    expect(group.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    expect(screen.getByRole('menuitem', { name: '移出' }).closest('[role="group"]')).toBeNull();   // the separator ended it
    const editor = screen.getByRole('menuitem', { name: /编辑者/ });
    expect(editor.hasAttribute('data-described')).toBe(true);
    expect(editor.querySelector('.lt-menu-description')!.textContent).toBe('可以修改文件和编译');
    // Typeahead still finds items inside groups.
    fireEvent.keyDown(menu, { key: '查' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /查看者/ }));
  });
});
