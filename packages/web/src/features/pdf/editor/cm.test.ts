// The PDF chunk carries no CodeMirror, and the CodeMirror the feature runs is the editor's
// (docs/contract-changes.md "2026-10-18 · PDF chunk budget"): only cm.ts loads @codemirror/*, only by
// dynamic import, and only @codemirror/state and @codemirror/view, which the editor imports statically;
// every other module of the feature imports types. The modules it loads are the editor's own instances.

import * as state from '@codemirror/state';
import * as view from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { loadCmCore } from './cm.ts';

const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], { query: '?raw', import: 'default', eager: true });

/** Runtime (non-type) static imports and re-exports of a module specifier prefix. */
function runtimeImports(source: string, prefix: string): string[] {
  const found: string[] = [];
  const re = /^\s*(import|export)\s+(?!type\b)([^;]*?)\s+from\s+'([^']+)'/gm;
  for (const m of source.matchAll(re)) if (m[3]!.startsWith(prefix)) found.push(m[0].trim());
  for (const m of source.matchAll(/^\s*import\s+'([^']+)'/gm)) if (m[1]!.startsWith(prefix)) found.push(m[0].trim());
  return found;
}

describe('CodeMirror in the PDF feature', () => {
  it('is imported statically by no module, and dynamically only by cm.ts', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(30);
    for (const [path, source] of Object.entries(sources)) {
      expect(runtimeImports(source, '@codemirror/'), path).toEqual([]);
      if (path !== './cm.ts') expect(source, path).not.toMatch(/import\(\s*'@codemirror\//);
    }
  });

  it('is only @codemirror/state and @codemirror/view, the two packages the editor imports itself', () => {
    const packages = new Set<string>();
    for (const source of Object.values(sources)) {
      for (const m of source.matchAll(/(?:from\s+|import\(\s*)'(@codemirror\/[^/']+)/g)) packages.add(m[1]!);
    }
    expect([...packages].sort()).toEqual(['@codemirror/state', '@codemirror/view']);
  });

  it('is loaded as the same module instances the editor uses', async () => {
    const core = await loadCmCore();
    expect(core.Prec).toBe(state.Prec);
    expect(core.RangeSet).toBe(state.RangeSet);
    expect(core.StateField).toBe(state.StateField);
    expect(core.EditorView).toBe(view.EditorView);
    expect(core.GutterMarker).toBe(view.GutterMarker);
    expect(core.showTooltip).toBe(view.showTooltip);
    expect(core.keymap).toBe(view.keymap);
  });
});
