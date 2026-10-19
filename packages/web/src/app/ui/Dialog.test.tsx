import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from './Button.tsx';
import { Dialog, DialogSection } from './Dialog.tsx';

afterEach(() => vi.useRealTimers());

function Harness({ confirmClose, withInput = true }: { confirmClose?: () => boolean; withInput?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>重命名</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="重命名论文"
        size="sm"
        confirmClose={confirmClose}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary">保存</Button>
          </>
        }
      >
        <DialogSection title="名称">{withInput ? <input aria-label="新名称" /> : <p>无输入</p>}</DialogSection>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('is a labelled modal dialog of the requested size; focus goes to the first field', () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: '重命名' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: '重命名论文' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.dataset.size).toBe('sm');
    expect(document.activeElement).toBe(screen.getByLabelText('新名称'));
    expect(screen.getByRole('heading', { name: '名称' })).toBeTruthy();
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('focuses the primary button when there is no field', () => {
    render(<Harness withInput={false} />);
    fireEvent.click(screen.getByRole('button', { name: '重命名' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '保存' }));
  });

  it('closes with Escape, ✕ and the scrim, and returns focus to the opener after the exit animation', () => {
    vi.useFakeTimers();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: '重命名' });
    for (const close of [
      () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
      () => fireEvent.click(screen.getByRole('button', { name: '关闭' })),
      () => fireEvent.click(document.querySelector('.lt-dialog-scrim')!),
    ]) {
      opener.focus();
      fireEvent.click(opener);
      expect(screen.getByRole('dialog')).toBeTruthy();
      act(close);
      expect(document.querySelector('.lt-dialog')!.getAttribute('data-state')).toBe('closing');
      act(() => vi.advanceTimersByTime(150));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
    expect(document.body.style.overflow).toBe('');
  });

  it('asks confirmClose before a user close', async () => {
    const confirm = vi.fn(() => false);
    render(<Harness confirmClose={confirm} />);
    fireEvent.click(screen.getByRole('button', { name: '重命名' }));
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    });
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));   // caller-initiated close skips the question
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('keeps Tab inside the dialog', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '重命名' }));
    const save = screen.getByRole('button', { name: '保存' });
    save.focus();
    fireEvent.keyDown(save, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(save);
  });

  it('renders a drag handle for the phone bottom sheet and can hide its header', () => {
    render(
      <Dialog open onClose={() => {}} title="快速切换" hideHeader size="md">
        <input aria-label="搜索" />
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: '快速切换' });
    expect(dialog.querySelector('.lt-dialog-handle')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull();
    expect(dialog.dataset.size).toBe('md');
  });
});
