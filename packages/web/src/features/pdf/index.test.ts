// The feature entry (ARCH §8.4): the fixed exports of PdfModule, and what registerPdfIntegrations adds to the
// editor — the two EditorBus methods, the compile shortcuts and the compile-error markers.

import { beforeEach, describe, expect, it } from 'vitest';
import type { PdfModule } from '../../app/contracts.ts';
import { getBusImpl, getEditorExtensions, registryVersion, resetRegistryForTests } from '../../app/registry.ts';
import * as pdf from './index.ts';

beforeEach(() => resetRegistryForTests());

describe('features/pdf', () => {
  it('has the fixed exports of PdfModule', () => {
    const m: PdfModule = pdf;
    expect(Object.keys(pdf).sort()).toEqual(['AdminCompilePanel', 'CompileButton', 'PdfPane', 'registerPdfIntegrations']);
    expect(typeof m.PdfPane).toBe('function');
  });

  it('registers the bus methods at once and the editor extensions by the time its promise resolves', async () => {
    const registered = pdf.registerPdfIntegrations();
    expect(typeof getBusImpl('requestCompile')).toBe('function');
    expect(typeof getBusImpl('showInPdf')).toBe('function');
    await registered;
    expect(getEditorExtensions().map(e => e.id)).toEqual(['pdf.compile-keymap', 'pdf.compile-lint']);

    // Idempotent: a second registration leaves the editors' extensions alone.
    const version = registryVersion();
    await pdf.registerPdfIntegrations();
    expect(registryVersion()).toBe(version + 2);   // only the two bus methods, set again
    expect(getEditorExtensions().map(e => e.id)).toEqual(['pdf.compile-keymap', 'pdf.compile-lint']);
  });

  it('does nothing when the bus is used outside a workspace', () => {
    pdf.registerPdfIntegrations();
    expect(() => getBusImpl('requestCompile')!('chain')).not.toThrow();
    expect(() => getBusImpl('showInPdf')!(1, 1, 0)).not.toThrow();
  });
});
