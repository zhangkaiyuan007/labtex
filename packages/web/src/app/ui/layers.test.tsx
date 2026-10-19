// Floating layers working together: menus, popovers, hover cards and tooltips inside a dialog, and the
// keyboard path out of a portaled layer. happy-dom does not compute stacking or run the browser's default
// Tab navigation, so these tests check where the layers render and where focus goes; the visual stacking
// rule is "inside the dialog root, after its panel" (LayerContainerContext).

import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from './Button.tsx';
import { Dialog } from './Dialog.tsx';
import { HoverCard } from './HoverCard.tsx';
import { Menu } from './Menu.tsx';
import { Popover } from './Popover.tsx';
import { Tooltip } from './Tooltip.tsx';

afterEach(() => vi.useRealTimers());

function DialogWithMenu({ onPick = () => {} }: { onPick?: (id: string) => void }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog open={open} onClose={() => setOpen(false)} title="邀请">
      <Menu items={[{ id: 'editor', label: '编辑者', onSelect: () => onPick('editor') }, { id: 'viewer', label: '查看者', onSelect: () => onPick('viewer') }]}>
        <Button>角色</Button>
      </Menu>
      <Popover label="有效期" content={<button>7 天</button>}>
        <Button>有效期</Button>
      </Popover>
      <input aria-label="最后" />
    </Dialog>
  );
}

describe('layers inside a dialog', () => {
  it('a menu and a popover opened in a dialog render inside its root, after the panel (so above it)', () => {
    const onPick = vi.fn();
    render(<DialogWithMenu onPick={onPick} />);
    const root = document.querySelector('.lt-dialog-root')!;
    const panel = screen.getByRole('dialog', { name: '邀请' });

    fireEvent.click(screen.getByRole('button', { name: '角色' }));
    const menu = screen.getByRole('menu');
    expect(menu.parentElement).toBe(root);
    expect(panel.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '查看者' }));
    expect(onPick).toHaveBeenCalledWith('viewer');
    expect(screen.getByRole('dialog', { name: '邀请' })).toBeTruthy();   // choosing did not close the dialog

    fireEvent.click(screen.getByRole('button', { name: '有效期' }));
    expect(screen.getByRole('dialog', { name: '有效期' }).parentElement).toBe(root);
  });

  it('outside the dialog the layers still go to document.body', () => {
    render(
      <Menu items={[{ id: 'a', label: 'A', onSelect: () => {} }]}>
        <Button>菜单</Button>
      </Menu>,
    );
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    expect(screen.getByRole('menu').parentElement).toBe(document.body);
  });

  it('Escape with a tooltip showing in a dialog closes the tooltip, then the dialog', () => {
    vi.useFakeTimers();
    render(
      <Dialog open onClose={() => {}} title="设置">
        <Tooltip content="说明">
          <button>帮助</button>
        </Tooltip>
      </Dialog>,
    );
    const help = screen.getByRole('button', { name: '帮助' });
    fireEvent.pointerEnter(help, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.keyDown(help, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(150));
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy();
  });
});

describe('Tab out of a portaled layer', () => {
  it('menu: Tab closes it and puts focus back on the trigger (the browser continues from there)', () => {
    render(
      <>
        <Menu items={[{ id: 'a', label: 'A', onSelect: () => {} }]}>
          <Button>菜单</Button>
        </Menu>
        <button>后面</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: '菜单' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = screen.getByRole('menuitem', { name: 'A' });
    expect(document.activeElement).toBe(item);
    const tab = fireEvent.keyDown(item, { key: 'Tab' });
    expect(tab).toBe(true);                               // not prevented: the default Tab still happens
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('menu in a dialog: Tab from the menu keeps focus inside the dialog', () => {
    render(<DialogWithMenu />);
    const trigger = screen.getByRole('button', { name: '角色' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menuitem', { name: '编辑者' }), { key: 'Tab' });
    expect(screen.getByRole('dialog', { name: '邀请' }).contains(document.activeElement)).toBe(true);
  });

  it('popover: Tab past the last control and Shift+Tab before the first land on the trigger and close it', () => {
    render(
      <>
        <Popover label="列表" content={<><button>一</button><button>二</button></>}>
          <Button>打开</Button>
        </Popover>
        <button>后面</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: '打开' });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '一' }));
    expect(fireEvent.keyDown(screen.getByRole('button', { name: '一' }), { key: 'Tab' })).toBe(true);   // inside: normal Tab
    expect(screen.queryByRole('dialog', { name: '列表' })).toBeTruthy();
    const last = screen.getByRole('button', { name: '二' });
    last.focus();
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    const first = screen.getByRole('button', { name: '一' });
    expect(fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(false);   // stops on the trigger
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('popover: focus moving elsewhere closes it; into a menu opened from it does not', () => {
    render(
      <>
        <Popover
          label="面板"
          content={
            <Menu items={[{ id: 'x', label: 'X', onSelect: () => {} }]}>
              <button>更多</button>
            </Menu>
          }
        >
          <Button>打开</Button>
        </Popover>
        <button>别处</button>
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    const more = screen.getByRole('button', { name: '更多' });
    fireEvent.click(more);
    const x = screen.getByRole('menuitem', { name: 'X' });
    fireEvent.blur(more, { relatedTarget: x });
    expect(screen.getByRole('dialog', { name: '面板' })).toBeTruthy();
    fireEvent.blur(more, { relatedTarget: screen.getByRole('button', { name: '别处' }) });
    expect(screen.getByRole('button', { name: '打开' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('hover card: Tab past its content returns to the trigger and closes it', () => {
    render(
      <HoverCard label="主稿" content={<button>跟随</button>}>
        <a href="#p">主稿</a>
      </HoverCard>,
    );
    const link = screen.getByRole('link');
    link.focus();
    fireEvent.keyDown(link, { key: 'ArrowRight' });
    const follow = screen.getByRole('button', { name: '跟随' });
    expect(document.activeElement).toBe(follow);
    fireEvent.keyDown(follow, { key: 'Tab' });
    expect(document.activeElement).toBe(link);
    expect(link.getAttribute('aria-describedby')).toBeNull();          // closed
  });
});
