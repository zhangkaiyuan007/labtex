import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { SegmentedControl } from './SegmentedControl.tsx';

describe('SegmentedControl', () => {
  function Demo() {
    const [v, setV] = useState<'edit' | 'pdf' | 'chat'>('edit');
    return (
      <SegmentedControl
        label="视图"
        value={v}
        onChange={setV}
        options={[{ value: 'edit', label: '编辑' }, { value: 'pdf', label: 'PDF', disabled: true }, { value: 'chat', label: '讨论' }]}
      />
    );
  }

  it('is a radiogroup; arrows move the selection and skip disabled options', () => {
    render(<Demo />);
    const group = screen.getByRole('radiogroup', { name: '视图' });
    const [edit, pdf, chat] = screen.getAllByRole('radio');
    expect(edit!.getAttribute('aria-checked')).toBe('true');
    expect(edit!.tabIndex).toBe(0);
    expect(chat!.tabIndex).toBe(-1);
    fireEvent.keyDown(edit!, { key: 'ArrowRight' });
    expect(chat!.getAttribute('aria-checked')).toBe('true');
    expect(pdf!.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(edit!);
    expect(edit!.getAttribute('aria-checked')).toBe('true');
    expect(group.children).toHaveLength(3);
  });

  it('↑ and ↓ move the selection too (radio group pattern)', () => {
    render(<Demo />);
    const [edit, , chat] = screen.getAllByRole('radio');
    fireEvent.keyDown(edit!, { key: 'ArrowDown' });
    expect(chat!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(chat!, { key: 'ArrowUp' });
    expect(edit!.getAttribute('aria-checked')).toBe('true');
  });
});
