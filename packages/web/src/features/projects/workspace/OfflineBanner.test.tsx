// Offline banner (DESIGN §2.4 离线横幅): appears 2 s after the connection went down (a blip shows nothing),
// counts the files with unsynced edits, turns into "已重新连接" once reconnected and synced, and goes 2 s later.

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { T } from '../../../app/testids.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { OFFLINE_BANNER_DELAY_MS, OfflineBanner, RECONNECTED_SHOW_MS } from './OfflineBanner.tsx';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const banner = () => screen.queryByTestId(T.offlineBanner);

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('OfflineBanner', () => {
  test('a short blip shows nothing', async () => {
    const s = new FakeCollabSession(1);
    render(<OfflineBanner session={s} />);
    act(() => s.setStatus('offline'));
    await advance(OFFLINE_BANNER_DELAY_MS - 100);
    act(() => s.setStatus('connected'));
    await advance(5000);
    expect(banner()).toBeNull();
  });

  test('down for 2 s: the banner with the unsynced count; back and synced: "已重新连接", then gone', async () => {
    const s = new FakeCollabSession(1);
    render(<OfflineBanner session={s} />);
    act(() => s.setStatus('offline'));
    await advance(OFFLINE_BANNER_DELAY_MS - 1);
    expect(banner()).toBeNull();
    await advance(1);
    expect(banner()?.textContent).toBe('连接已断开 · 正在重连…');
    expect(banner()?.getAttribute('data-phase')).toBe('offline');
    s.setUnsyncedChanges(4, 30);   // one Yjs update per keystroke: the banner counts the file, not the updates
    await advance(1000);
    expect(banner()?.textContent).toBe('连接已断开 · 1 个文件有未同步的修改 · 正在重连…');
    act(() => s.setStatus('connecting'));
    expect(banner()?.textContent).toContain('1 个文件有未同步的修改');   // still down while redialling
    s.setUnsyncedChanges(4, 0);
    act(() => s.setStatus('connected'));
    await advance(0);
    expect(banner()?.textContent).toBe('已重新连接');
    expect(banner()?.getAttribute('data-phase')).toBe('reconnected');
    await advance(RECONNECTED_SHOW_MS);
    expect(banner()).toBeNull();
  });

  test('counts files with unsynced changes when the session knows them (WP3: also edits stored before a reload)', async () => {
    const s = Object.assign(new FakeCollabSession(1), { files: 2, unsyncedFiles() { return this.files; } });
    s.setUnsyncedCount(57);
    render(<OfflineBanner session={s} />);
    act(() => s.setStatus('offline'));
    await advance(OFFLINE_BANNER_DELAY_MS);
    expect(banner()?.textContent).toBe('连接已断开 · 2 个文件有未同步的修改 · 正在重连…');
    s.files = 0;
    await advance(1000);
    expect(banner()?.textContent).toBe('连接已断开 · 正在重连…');
  });

  test('"已重新连接" waits until the edits made offline have reached the server', async () => {
    const s = new FakeCollabSession(1);
    let release!: (ok: boolean) => void;
    vi.spyOn(s, 'waitForSynced').mockImplementation(() => new Promise(r => (release = r)));
    render(<OfflineBanner session={s} />);
    act(() => s.setStatus('offline'));
    await advance(OFFLINE_BANNER_DELAY_MS);
    act(() => s.setStatus('connected'));
    await advance(500);
    expect(banner()?.getAttribute('data-phase')).toBe('offline');
    await act(async () => release(true));
    expect(banner()?.textContent).toBe('已重新连接');
  });
});
