import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from './Button.tsx';
import { Popover } from './Popover.tsx';

describe('Popover', () => {
  it('toggles from its trigger, focuses its content and returns focus on Escape', () => {
    render(
      <Popover label="已解决的批注" width={280} content={close => <button onClick={close}>关闭列表</button>}>
        <Button>已解决 (3)</Button>
      </Popover>,
    );
    const trigger = screen.getByRole('button', { name: '已解决 (3)' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    trigger.focus();
    fireEvent.click(trigger);
    const panel = screen.getByRole('dialog', { name: '已解决的批注' });
    expect(panel.style.width).toBe('280px');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭列表' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes from inside through the render function and on outside press', () => {
    render(
      <>
        <Popover label="列表" content={close => <button onClick={close}>完成</button>}>
          <Button>打开</Button>
        </Popover>
        <span>elsewhere</span>
      </>,
    );
    const trigger = screen.getByRole('button', { name: '打开' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByText('elsewhere'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('a press inside a nested layer does not close the outer one', () => {
    render(
      <Popover label="外层" content={<Popover label="内层" content={<span>inner content</span>}><Button>内</Button></Popover>}>
        <Button>外</Button>
      </Popover>,
    );
    fireEvent.click(screen.getByRole('button', { name: '外' }));
    fireEvent.click(screen.getByRole('button', { name: '内' }));
    fireEvent.pointerDown(screen.getByText('inner content'));
    expect(screen.getByRole('dialog', { name: '外层' })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '内层' })).toBeTruthy();
    // Escape closes only the top layer.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '内' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: '外' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('can be controlled', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(<Popover label="p" open={false} onOpenChange={onOpenChange} content="x"><Button>t</Button></Popover>);
    fireEvent.click(screen.getByRole('button', { name: 't' }));
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<Popover label="p" open onOpenChange={onOpenChange} content="x"><Button>t</Button></Popover>);
    expect(screen.getByRole('dialog', { name: 'p' })).toBeTruthy();
  });
});
