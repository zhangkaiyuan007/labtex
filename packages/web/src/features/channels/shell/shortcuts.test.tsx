// F6 / Shift+F6 between the regions of a channel page, "?" for the shortcut list (DESIGN §6.3), and the
// skip link "跳到输入框" (DESIGN §6.2).

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ChannelShortcuts, focusComposer, focusRegion, regionsOnScreen, SkipToComposer } from './shortcuts.tsx';

function page(composer = '<textarea data-testid="composer"></textarea>'): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = `
    <aside class="lt-left"><a href="/c/1">acl-2027</a></aside>
    <main><header class="lt-th"><h1>审稿意见回复</h1></header><div class="lt-timeline" tabindex="0"></div>${composer}</main>
    <aside class="lt-right" style="display:none"></aside>`;
  document.body.append(root);
  return root;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('regions', () => {
  test('F6 walks left column → channel header → timeline → composer and wraps; Shift+F6 goes back; hidden regions are skipped', () => {
    const root = page();
    expect(regionsOnScreen(root).map(e => e.className || e.dataset.testid)).toEqual(['lt-left', 'lt-th', 'lt-timeline', 'composer']);
    expect(focusRegion(false, root)?.className).toBe('lt-left');
    expect(document.activeElement?.className).toBe('lt-left');
    expect(focusRegion(false, root)?.className).toBe('lt-th');
    expect(focusRegion(false, root)?.className).toBe('lt-timeline');
    expect(focusRegion(false, root)?.dataset.testid).toBe('composer');
    expect(focusRegion(false, root)?.className).toBe('lt-left');
    expect(focusRegion(true, root)?.dataset.testid).toBe('composer');
  });
});

describe('ChannelShortcuts', () => {
  test('"?" opens the list unless the focus is in a text field; F6 is taken from the browser', () => {
    page();
    render(<ChannelShortcuts />);
    const composer = screen.getByTestId('composer');
    composer.focus();
    fireEvent.keyDown(composer, { key: '?' });
    expect(screen.queryByRole('dialog', { name: '快捷键' })).toBeNull();

    composer.blur();
    act(() => { fireEvent.keyDown(window, { key: '?' }); });
    const dialog = screen.getByRole('dialog', { name: '快捷键' });
    expect(dialog.textContent).toContain('在当前话题里搜索');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '快捷键' })).toBeNull();

    const f6 = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    window.dispatchEvent(f6);
    expect(f6.defaultPrevented).toBe(true);
    expect(document.activeElement?.className).toBe('lt-left');
  });
});

describe('跳到输入框', () => {
  test('the skip link moves the focus to the composer without touching the URL', () => {
    page();
    render(<SkipToComposer />);
    const link = screen.getByRole('link', { name: '跳到输入框' });
    const before = location.href;
    fireEvent.click(link);
    expect(document.activeElement).toBe(screen.getByTestId('composer'));
    expect(location.href).toBe(before);
  });

  test('without a composer it focuses what stands in its place', () => {
    const root = page('<div class="lt-composer-blocked"><button type="button">加入频道</button></div>');
    expect(focusComposer(root)).toBe(true);
    expect(document.activeElement?.textContent).toBe('加入频道');
    document.body.innerHTML = '';
    const closed = page('<div class="lt-composer-blocked"><span>这个话题已关闭</span></div>');
    expect(focusComposer(closed)).toBe(true);
    expect(document.activeElement?.className).toBe('lt-composer-blocked');
  });
});
