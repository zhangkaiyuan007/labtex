// The editor extensions are registered once their CodeMirror is loaded (register.ts): the promise resolves
// when both are in the registry, repeated registration changes nothing, a registry that was emptied gets
// them back, and a failed load is logged and retried by the next call.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorBus, EditorExtContext, FileHandle } from '../../../app/contracts.ts';
import { getEditorExtensions, registryVersion, resetRegistryForTests } from '../../../app/registry.ts';
import { FakeCollabSession } from '../../../app/testing/FakeCollabSession.ts';
import { PROJECT_ID } from '../test-fixtures.ts';
import { loadCmCore, type CmCore } from './cm.ts';
import { editorIntegrations, KEYMAP_EXTENSION_ID, LINT_EXTENSION_ID, registerEditorIntegrations } from './register.ts';

const ctx: EditorExtContext = {
  projectId: PROJECT_ID, fileId: 101, file: {} as FileHandle, role: 'editor', bus: {} as EditorBus, collab: new FakeCollabSession(PROJECT_ID),
};
const factoryOf = (id: string) => getEditorExtensions().find(e => e.id === id)?.factory;

beforeEach(() => resetRegistryForTests());
afterEach(() => vi.restoreAllMocks());

describe('registerEditorIntegrations', () => {
  it('resolves once the compile keymap and the compile markers are registered', async () => {
    const pending = registerEditorIntegrations();
    await pending;
    expect(getEditorExtensions().map(e => e.id)).toEqual([KEYMAP_EXTENSION_ID, LINT_EXTENSION_ID]);
    // The factories build CodeMirror extensions (the keymap and its workspace plugin; the gutter and fields).
    expect((factoryOf(KEYMAP_EXTENSION_ID)!(ctx) as unknown[]).length).toBeGreaterThan(0);
    expect((factoryOf(LINT_EXTENSION_ID)!(ctx) as unknown[]).length).toBeGreaterThan(0);
  });

  it('changes nothing when called again, and puts the same factories back into an emptied registry', async () => {
    await registerEditorIntegrations();
    const keymap = factoryOf(KEYMAP_EXTENSION_ID);
    const version = registryVersion();
    await registerEditorIntegrations();                // the router registering again
    expect(registryVersion()).toBe(version);           // editors are not made to rebuild

    resetRegistryForTests();
    await registerEditorIntegrations();
    expect(factoryOf(KEYMAP_EXTENSION_ID)).toBe(keymap);
    expect(factoryOf(LINT_EXTENSION_ID)).toBeDefined();
  });
});

describe('editorIntegrations', () => {
  it('loads CodeMirror once for any number of calls', async () => {
    const load = vi.fn(loadCmCore);
    const register = editorIntegrations(load);
    await Promise.all([register(), register()]);
    await register();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('logs a failed load, registers nothing, and loads again on the next call', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const load = vi.fn<() => Promise<CmCore>>().mockRejectedValueOnce(new Error('chunk gone')).mockImplementation(loadCmCore);
    const register = editorIntegrations(load);

    await expect(register()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(getEditorExtensions()).toEqual([]);

    await register();
    expect(load).toHaveBeenCalledTimes(2);
    expect(getEditorExtensions().map(e => e.id)).toEqual([KEYMAP_EXTENSION_ID, LINT_EXTENSION_ID]);
  });
});
