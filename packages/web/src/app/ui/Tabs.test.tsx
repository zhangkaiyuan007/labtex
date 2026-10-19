import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Tabs, tabPanelProps } from './Tabs.tsx';

describe('Tabs', () => {
  function Demo() {
    const [v, setV] = useState('papers');
    return (
      <>
        <Tabs
          idBase="info"
          label="频道信息"
          value={v}
          onChange={setV}
          items={[{ value: 'papers', label: '论文' }, { value: 'members', label: '成员' }, { value: 'files', label: '文件' }]}
        />
        <div {...tabPanelProps('info', v)}>panel {v}</div>
      </>
    );
  }

  it('wires tabs to panels and moves with the keyboard', () => {
    render(<Demo />);
    const tabs = screen.getAllByRole('tab');
    expect(screen.getByRole('tablist', { name: '频道信息' })).toBeTruthy();
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tabs[0]!.id);
    expect(tabs[0]!.getAttribute('aria-controls')).toBe('info-panel-papers');
    fireEvent.keyDown(tabs[0]!, { key: 'End' });
    expect(tabs[2]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('panel files');
    fireEvent.keyDown(tabs[2]!, { key: 'ArrowRight' });   // wraps around
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tabs[1]!);
    expect(screen.getByRole('tabpanel').textContent).toBe('panel members');
    expect(tabs[1]!.querySelector('.lt-tab-label')!.getAttribute('data-text')).toBe('成员');
  });
});
