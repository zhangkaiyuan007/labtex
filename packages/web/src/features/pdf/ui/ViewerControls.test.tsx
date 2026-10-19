// The right group of the PDF toolbar (DESIGN §4.14): page field, zoom out / in, the zoom menu, dark pages.
// They drive the mounted viewer through its controller in the store.

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfViewerController } from '../local-types.ts';
import { resetPdfStoreForTests, usePdfStore } from '../store.ts';
import { PROJECT_ID } from '../test-fixtures.ts';
import { parseZoomPercent, ViewerControls } from './ViewerControls.tsx';

function controller(): { [K in keyof PdfViewerController]: ReturnType<typeof vi.fn> } {
  return { setScale: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn(), goToPage: vi.fn(), topPoint: vi.fn(), focus: vi.fn() };
}

beforeEach(() => {
  localStorage.clear();
  resetPdfStoreForTests();
});

function mount() {
  const c = controller();
  act(() => {
    usePdfStore.getState().setController({ projectId: PROJECT_ID, api: c as unknown as PdfViewerController });
    usePdfStore.getState().patch(PROJECT_ID, { viewer: { page: 3, pages: 14, scale: 1.25, scaleValue: 'page-width' } });
  });
  render(<ViewerControls projectId={PROJECT_ID} />);
  return c;
}

describe('parseZoomPercent', () => {
  it('takes 10–999 %, with or without the sign', () => {
    expect(parseZoomPercent('150')).toBe('1.5');
    expect(parseZoomPercent(' 75% ')).toBe('0.75');
    expect(parseZoomPercent('10')).toBe('0.1');
    expect(parseZoomPercent('999')).toBe('9.99');
    expect(parseZoomPercent('9')).toBeNull();
    expect(parseZoomPercent('1000')).toBeNull();
    expect(parseZoomPercent('big')).toBeNull();
  });
});

describe('ViewerControls', () => {
  it('shows the page and goes to the page typed in', () => {
    const c = mount();
    const field = screen.getByRole('textbox', { name: '页码' }) as HTMLInputElement;
    expect(field.value).toBe('3');
    expect(screen.getByText('/ 14')).toBeTruthy();
    fireEvent.change(field, { target: { value: '9' } });
    fireEvent.submit(field.form!);
    expect(c.goToPage).toHaveBeenCalledWith(9);
    fireEvent.change(field, { target: { value: '99' } });
    fireEvent.submit(field.form!);
    expect(c.goToPage).toHaveBeenCalledTimes(1);
    expect(field.value).toBe('3');   // out of range: back to the current page
  });

  it('zooms with the buttons and the menu', async () => {
    const c = mount();
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    fireEvent.click(screen.getByRole('button', { name: '缩小' }));
    expect(c.zoomIn).toHaveBeenCalledTimes(1);
    expect(c.zoomOut).toHaveBeenCalledTimes(1);

    const trigger = screen.getByRole('button', { name: '缩放 125%' });
    fireEvent.click(trigger);
    const options = await screen.findByRole('group', { name: '缩放选项' });
    fireEvent.click(within(options).getByRole('button', { name: '200%' }));
    expect(c.setScale).toHaveBeenLastCalledWith('2');
    fireEvent.click(trigger);
    fireEvent.click(within(await screen.findByRole('group', { name: '缩放选项' })).getByRole('button', { name: '适应高度' }));
    expect(c.setScale).toHaveBeenLastCalledWith('page-height');
  });

  it('takes a custom zoom between 10 and 999 %', async () => {
    const c = mount();
    fireEvent.click(screen.getByRole('button', { name: '缩放 125%' }));
    const input = await screen.findByRole('textbox', { name: '自定义缩放（10% 到 999%）' });
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.submit(input.closest('form')!);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(c.setScale).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '130' } });
    fireEvent.submit(input.closest('form')!);
    expect(c.setScale).toHaveBeenCalledWith('1.3');
  });

  it('toggles dark pages', () => {
    mount();
    const dark = screen.getByRole('button', { name: '暗色 PDF' });
    expect(dark.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(dark);
    expect(usePdfStore.getState().dark).toBe(true);
    expect(dark.getAttribute('aria-pressed')).toBe('true');
  });

  it('is disabled without a viewer', () => {
    render(<ViewerControls projectId={PROJECT_ID} />);
    expect(screen.getByRole('button', { name: '放大' }).hasAttribute('disabled')).toBe(true);
    expect((screen.getByRole('textbox', { name: '页码' }) as HTMLInputElement).disabled).toBe(true);
  });
});
