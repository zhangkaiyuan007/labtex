// Latency regression (ARCH §9.1, §9.6; REQUIREMENTS 访问速度): A types one character every 100 ms into a file B
// has open; B notes when each character appears. p95 of A → B must stay under 50 ms on localhost (fake runner).
// The numbers go to the CI log (one `[latency]` line) and to the test's attachments. The measuring code is
// e2e/harness/latency.ts.
//
//   "A → B keystroke visible …"   the regression itself. It needs the real editor and collaboration (WP3, WP7),
//                                 so it is @integration as well as @latency.
//   "harness: the probe …"        checks the probe today, without the editor: two plain pages in two contexts
//                                 joined by a relay with a known delay. It must measure about that delay, which
//                                 shows that the clock alignment, the keydown timestamps, the MutationObserver
//                                 and the widget filter all work.
import { expect, test, type Page } from '@playwright/test';
import { T } from '../packages/web/src/app/testids.ts';
import { seedProject } from './harness/data.ts';
import { e2eRunner, storageStatePath } from './harness/env.ts';
import {
  clockOffset, collectLatencies, installKeyRecorder, installReceiver, keySequence, LATENCY_MARKER, latencyLine, seenCount,
  typeSequence,
} from './harness/latency.ts';

const KEYSTROKES = 60;
const WARMUP = 5;
const INTERVAL_MS = 100;
const P95_LIMIT_MS = 50;

test('A → B keystroke visible p95 < 50 ms @latency @integration', async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const doc = `\\documentclass{article}\n\\begin{document}\nLatency probe.\n\\end{document}\n${LATENCY_MARKER}`;
  const project = await seedProject({ owner: 'alice', editors: ['bob'], name: 'Latency probe', files: { 'main.tex': doc } });
  const wide = { viewport: { width: 1920, height: 1080 } };
  const [ctxA, ctxB] = await Promise.all([
    browser.newContext({ ...wide, storageState: storageStatePath('alice') }),
    browser.newContext({ ...wide, storageState: storageStatePath('bob') }),
  ]);
  try {
    const [a, b] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    await Promise.all([a.goto(`/p/${project.id}`), b.goto(`/p/${project.id}`)]);
    const markerLine = (p: Page) => p.getByTestId(T.editor).locator('.cm-line', { hasText: LATENCY_MARKER });
    await Promise.all([expect(markerLine(a)).toBeVisible({ timeout: 20_000 }), expect(markerLine(b)).toBeVisible({ timeout: 20_000 })]);

    const sequence = keySequence(KEYSTROKES);
    await installReceiver(b, { marker: LATENCY_MARKER, sequence });
    await installKeyRecorder(a);
    await markerLine(a).click();
    await a.keyboard.press('End');
    const clock = await clockOffset(a, b);

    await typeSequence(a, sequence, INTERVAL_MS);
    await expect.poll(() => seenCount(b), { timeout: 10_000 }).toBe(KEYSTROKES);

    const result = { runner: e2eRunner(), intervalMs: INTERVAL_MS, ...(await collectLatencies(a, b, clock, WARMUP)) };
    console.log(latencyLine(`A→B keystroke visible (localhost, runner ${result.runner})`, result));
    await testInfo.attach('latency.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.p95, `p95 of A → B must stay under ${P95_LIMIT_MS} ms`).toBeLessThan(P95_LIMIT_MS);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

/** A page shaped like the editor where it matters to the probe: `.cm-content` > `.cm-line`, a cursor-label widget. */
const PROBE_PAGE = `<!doctype html><meta charset="utf-8">
<div data-testid="editor"><div class="cm-content" contenteditable="true">
  <div class="cm-line">\\begin{document}</div>
  <div class="cm-line" id="probe"><span contenteditable="false">Bob</span>${LATENCY_MARKER}</div>
</div></div>`;

test('harness: the probe measures a relay delay it is told about @latency', async ({ browser }, testInfo) => {
  test.setTimeout(60_000);
  const [ctxA, ctxB] = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const [a, b] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);

    // The relay: every key A types reaches B's marker line `delay` ms later, through the test process. It also
    // drops a widget with a remote name into the line, which the probe must not mistake for typed text.
    let delay = 0;
    await a.exposeBinding('__ltRelay', (_source, key: string) => {
      setTimeout(() => {
        void b.evaluate(k => {
          const line = document.getElementById('probe')!;
          const last = line.lastChild;
          if (last instanceof Text) last.appendData(k);
          else line.append(k);
          const label = line.querySelector('span[contenteditable="false"]')!;
          label.textContent = label.textContent === 'Bob' ? 'Carol' : 'Bob';
        }, key).catch(() => {});
      }, delay);
    });

    const results: Record<string, unknown> = {};
    for (const d of [0, 80]) {
      delay = d;
      // Fresh pages for each round (setContent also drops the previous round's listeners and observer).
      await Promise.all([a.setContent(PROBE_PAGE), b.setContent(PROBE_PAGE)]);
      await a.evaluate(() => {
        document.addEventListener('keydown', e => {
          if (e.key.length === 1) (window as unknown as { __ltRelay(k: string): void }).__ltRelay(e.key);
        });
      });
      const sequence = keySequence(30);
      await installReceiver(b, { marker: LATENCY_MARKER, sequence });
      await installKeyRecorder(a);
      await a.locator('#probe').click();
      await a.keyboard.press('End');
      const clock = await clockOffset(a, b);
      await typeSequence(a, sequence, 50);
      await expect.poll(() => seenCount(b), { timeout: 10_000 }).toBe(sequence.length);
      const r = await collectLatencies(a, b, clock, 3);
      console.log(latencyLine(`harness self-test, relay delay ${d} ms`, r));
      results[`delay${d}`] = r;

      // Never earlier than the relay delay (beyond the clock's uncertainty), and typically not much later: the
      // relay's own overhead is two DevTools round trips through the test process. Only the median is held to
      // that, since on a busy machine (CI, other jobs) the relay's tail says nothing about the probe. A delay
      // the regression must catch does push p95 over its limit.
      expect(r.n).toBe(sequence.length - 3);
      expect(Math.min(...r.latencies)).toBeGreaterThanOrEqual(d - r.clockErrorMs - 1);
      expect(r.p50).toBeLessThan(d + 30);
      if (d >= P95_LIMIT_MS) expect(r.p95).toBeGreaterThanOrEqual(P95_LIMIT_MS);
    }
    await testInfo.attach('latency-selftest.json', { body: JSON.stringify(results, null, 2), contentType: 'application/json' });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
