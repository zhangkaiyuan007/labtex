// Editor latency regression (ARCH §9.1, §9.6 editor/* @latency, §11 WP7; REQUIREMENTS 访问速度): in a 3000-line
// paper with 3 remote typists typing continuously, a local keystroke must reach the next frame within 32 ms at
// p95. Measured in the local page with PerformanceEventTiming: an entry's `duration` runs from the key event's
// timestamp to the next paint after it was handled (rounded to 8 ms). The browser reports only entries of 16 ms
// and more (the minimum durationThreshold), so a keystroke without an entry took under 16 ms; it counts as 0
// here, which does not change whether p95 is under 32 ms.
//
// The remote typists are bob, carol and guest as Hocuspocus clients in the test process (remote.ts): each types
// into its own line one character every 80 / 100 / 120 ms and ends an input burst every 2.5 s, all inside the
// local viewport. Every one of their keystrokes therefore reaches the local editor as a remote change and a
// moved caret (with its name tag), and every burst as a recent-insert range — while this machine renders only
// the local page, as it would with the typists on their own computers. The result is printed as one
// `[latency]` line and attached as JSON.
//
// Two conditions make the page the one a person has in front of them (docs/wp/WP7.md "延迟 e2e"):
// - Frames are composited on the GPU. Headless Chrome composites in software by default, which redraws every
//   tile of the 1600 × 1000 workspace on the CPU for each frame and alone costs a frame of latency. The spec
//   launches its own Chrome (the project's launch options plus --enable-gpu --use-angle=gl); on a machine
//   without a usable GPU Chrome falls back to software, and the printed renderer says so.
// - Auto-compile runs at the production timings (§10.5 defaults) during the measurement. The harness shortens
//   them for the compile specs (autoMaxWaitMs 600, §9.6), which with people typing all the time means a new
//   PDF to render every 0.6 s instead of every 5 s. They are restored afterwards.
//
// @integration: needs the paper page (WP3 layout and CollabSession, WP1 sessions) around the editor (§11.0).

import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { CSRF_HEADER, DEFAULT_RUNTIME_SETTINGS } from '@labtex/shared';
import { E2E_SETTINGS, SEED_USERS } from '../harness/env.ts';
import { seedProject } from '../harness/data.ts';
import { percentile } from '../harness/latency.ts';
import { closeAll, cursorToEndOf, editorText, line, openPaper, remoteCaret, signIn, type Person } from './helpers.ts';
import { RemoteTypist } from './remote.ts';

const LINES = 3000;
const KEYSTROKES = 200;
const INTERVAL_MS = 100;
const REMOTE_INTERVALS_MS = [80, 100, 120];
/** A remote typist ends a burst (one RecentEdit) this often, as after a pause. */
const REMOTE_BURST_MS = 2500;
const P95_LIMIT_MS = 32;
/** Chrome flags for GPU compositing in headless mode (falls back to software without a GPU). */
const GPU_ARGS = ['--enable-gpu', '--use-angle=gl'];

const LOCAL_MARKER = '% local typist:';
const REMOTE_MARKERS = ['% remote typist 1:', '% remote typist 2:', '% remote typist 3:'];
const REMOTE_NAMES = ['bob', 'carol', 'guest'] as const;

/**
 * A paper of exactly LINES lines: headings every 40 lines, prose with math and comments, the typists' lines near
 * the top, and an appendix near the end (the outline then re-reads the paper for `\appendix` after every change
 * to a line with a command or a comment before it, outline/appendix.ts: the expensive case).
 */
function paper(): string {
  const lines = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\begin{document}'];
  for (let i = 0; lines.length < LINES - 1; i++) {
    const n = lines.length + 1;
    if (n === 12) lines.push(REMOTE_MARKERS[0]!);
    else if (n === 16) lines.push(REMOTE_MARKERS[1]!);
    else if (n === 20) lines.push(REMOTE_MARKERS[2]!);
    else if (n === 24) lines.push(LOCAL_MARKER);
    else if (n === LINES - 150) lines.push('\\appendix');
    else if (i % 40 === 0) lines.push(`\\section{Section ${i / 40 + 1}}`);
    else if (i % 40 === 20) lines.push(`\\subsection{Details ${i}}`);
    else lines.push(`Sentence ${i} of the latency paper, with inline math $a_{${i}} + b^2$ and a citation \\cite{key${i % 7}}. % note ${i}`);
  }
  lines.push('\\end{document}');
  return lines.join('\n');
}

/** Installed before the page's own scripts: Event Timing entries of keys, and the timestamp of every key press. */
function installEventTiming(): void {
  const w = window as unknown as { __ltEvents: { startTime: number; duration: number }[]; __ltKeys: number[] };
  w.__ltEvents = [];
  w.__ltKeys = [];
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) if (e.name === 'keydown' || e.name === 'keypress') w.__ltEvents.push({ startTime: e.startTime, duration: e.duration });
  }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit);
  document.addEventListener('keydown', e => {
    if (e.key.length === 1) w.__ltKeys.push(e.timeStamp);
  }, true);
}

/** The WebGL renderer string: the GPU, or SwiftShader when Chrome renders in software. */
function renderer(page: Page): Promise<string> {
  return page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return 'no WebGL';
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  });
}

/** PATCH /api/admin/settings as `admin` (alice is the seeded admin). */
async function patchCompileSettings(admin: Person, compile: Partial<typeof DEFAULT_RUNTIME_SETTINGS.compile>): Promise<void> {
  const res = await admin.ctx.request.patch('/api/admin/settings', { data: { compile }, headers: { [CSRF_HEADER]: '1' } });
  expect(res.ok(), `PATCH /api/admin/settings → ${res.status()}`).toBe(true);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const keyAt = (i: number) => (i % 6 === 5 ? ' ' : String.fromCharCode(97 + (i % 26)));

// No trace here: Playwright's tracing snapshots the page's DOM around every action, inside the page under test,
// so each keystroke would pay for a snapshot of the workspace and the measurement would time the recorder.
test.use({ trace: 'off' });

test('editor keystroke → next frame p95 < 32 ms, 3000 lines, 3 remote typists @latency @integration', async ({}, testInfo) => {
  test.setTimeout(150_000);
  const launch = testInfo.project.use.launchOptions ?? {};
  const browser: Browser = await chromium.launch({ ...launch, headless: true, args: [...(launch.args ?? []), ...GPU_ARGS] });
  const project = await seedProject({ owner: 'alice', editors: [...REMOTE_NAMES], name: 'Editor latency', files: { 'main.tex': paper() } });
  const fileId = project.files.find(f => f.path === 'main.tex')!.id;
  const local = await signIn(browser, 'alice');
  const remotes: RemoteTypist[] = [];
  let typing = true;
  let loops: Promise<void>[] = [];
  const { autoIdleMs, autoMaxWaitMs, fullAfterIdleMs } = DEFAULT_RUNTIME_SETTINGS.compile;
  await patchCompileSettings(local, { autoIdleMs, autoMaxWaitMs, fullAfterIdleMs });
  try {
    await local.page.addInitScript(installEventTiming);
    await openPaper(local.page, project.id, LOCAL_MARKER);
    const gpu = await renderer(local.page);
    remotes.push(...await Promise.all(REMOTE_NAMES.map(name => RemoteTypist.connect(name, project.id, fileId))));
    await cursorToEndOf(local.page, LOCAL_MARKER);

    // The remote typists start and keep going until the local typing is over.
    loops = remotes.map(async (typist, i) => {
      let burstAt = Date.now();
      for (let k = 0; typing; k++) {
        typist.typeAtEndOf(REMOTE_MARKERS[i]!, keyAt(k));
        if (Date.now() - burstAt >= REMOTE_BURST_MS) {
          typist.endBurst();
          burstAt = Date.now();
        }
        await sleep(REMOTE_INTERVALS_MS[i]!);
      }
      typist.endBurst();
    });
    // Their carets and first bursts are on screen before the measurement starts.
    for (const name of REMOTE_NAMES) await expect(remoteCaret(local.page, SEED_USERS[name].displayName)).toHaveCount(1, { timeout: 10_000 });
    await expect(line(local.page, REMOTE_MARKERS[0]!).locator('.lt-recent')).not.toHaveCount(0, { timeout: 10_000 });
    const before = await editorText(local.page);
    await local.page.evaluate(() => {
      const w = window as unknown as { __ltEvents: unknown[]; __ltKeys: unknown[] };
      w.__ltEvents.length = 0;
      w.__ltKeys.length = 0;
    });

    // Local typing on a fixed schedule.
    const start = Date.now();
    for (let i = 0; i < KEYSTROKES; i++) {
      await local.page.keyboard.press(keyAt(i) === ' ' ? 'Space' : keyAt(i));
      await sleep(Math.max(0, start + (i + 1) * INTERVAL_MS - Date.now()));
    }
    await sleep(300);
    typing = false;
    await Promise.all(loops);

    const { events, keys } = await local.page.evaluate(() => {
      const w = window as unknown as { __ltEvents: { startTime: number; duration: number }[]; __ltKeys: number[] };
      return { events: w.__ltEvents, keys: w.__ltKeys };
    });
    // The remote typing really reached the local editor meanwhile (the run is not vacuous), and the local
    // keystrokes all landed.
    const after = await editorText(local.page);
    const lengthOf = (text: string, marker: string) => text.split('\n').find(l => l.startsWith(marker))?.length ?? 0;
    const grown = REMOTE_MARKERS.map(m => lengthOf(after, m) - lengthOf(before, m));
    for (const g of grown) expect(g, 'every remote typist kept typing during the measurement').toBeGreaterThan(KEYSTROKES / 2);
    expect(lengthOf(after, LOCAL_MARKER) - lengthOf(before, LOCAL_MARKER)).toBe(KEYSTROKES);
    expect(keys).toHaveLength(KEYSTROKES);

    // Per keystroke: the longest keydown / keypress entry that started with it; none = under 16 ms.
    const perKey = keys.map(t => Math.max(0, ...events.filter(e => e.startTime >= t - 1 && e.startTime < t + INTERVAL_MS / 2).map(e => e.duration)));
    const sorted = [...perKey].sort((a, b) => a - b);
    const result = {
      lines: LINES, remoteTypists: remotes.length, keystrokes: perKey.length, intervalMs: INTERVAL_MS, renderer: gpu,
      compile: { autoIdleMs, autoMaxWaitMs, fullAfterIdleMs },
      p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1)!,
      atLeast16: perKey.filter(d => d >= 16).length, atLeast32: perKey.filter(d => d >= P95_LIMIT_MS).length,
      remoteCharsTyped: grown, perKey,
    };
    const ms = (v: number) => (v === 0 ? '<16' : String(v));
    console.log(`[latency] editor keystroke → next frame (${LINES} lines, ${remotes.length} remote typists): n=${result.keystrokes} ` +
      `p50=${ms(result.p50)} ms p95=${ms(result.p95)} ms max=${ms(result.max)} ms (≥16 ms: ${result.atLeast16}, ≥32 ms: ${result.atLeast32}); ` +
      `renderer: ${gpu}`);
    await testInfo.attach('editor-latency.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.p95, `p95 of keystroke → next frame must stay under ${P95_LIMIT_MS} ms`).toBeLessThan(P95_LIMIT_MS);
  } finally {
    typing = false;
    await Promise.allSettled(loops);
    for (const r of remotes) r.destroy();
    await patchCompileSettings(local, E2E_SETTINGS.compile).catch(() => {});
    await closeAll([local]);
    await browser.close();
  }
});
