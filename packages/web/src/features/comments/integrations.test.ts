import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { EditorExtContext } from '../../app/contracts.ts';
import { isPersistedQueryKey, qk } from '../../app/query.ts';
import { getEditorExtensions, getEditorMenuItems, getMenubarItems, registryVersion, resetRegistryForTests } from '../../app/registry.ts';
import { T } from '../../app/testids.ts';
import * as entry from './index.ts';
import { addCommentMenuItem, COMMENTS_EXTENSION_ID, insertCommentMenubarItem, resetCommentsIntegrationsForTests } from './integrations.ts';
import { useComments, resetCommentsStoreForTests } from './store.ts';
import { draftField } from './extension/state.ts';
import { fakeBus, mountEditor, stubCommentsApi } from './test-fixtures.ts';

beforeEach(() => {
  resetRegistryForTests();
  resetCommentsIntegrationsForTests();
  resetCommentsStoreForTests();
});
afterEach(() => {
  resetRegistryForTests();
  resetCommentsIntegrationsForTests();
  vi.unstubAllGlobals();
});

test('the entry exports exactly the fixed names of ARCH §8.4', () => {
  expect(Object.keys(entry).sort()).toEqual(['ReviewPanel', 'registerCommentsIntegrations']);
});

test('registers the editor extension, the selection item and 插入 → 批注, once', () => {
  entry.registerCommentsIntegrations();
  expect(getEditorExtensions().map(e => e.id)).toEqual([COMMENTS_EXTENSION_ID]);
  expect(getEditorMenuItems().map(i => i.id)).toEqual([T.addComment]);
  expect(getMenubarItems('insert').map(i => i.id)).toEqual(['comments.add']);
  const v = registryVersion();
  entry.registerCommentsIntegrations();
  expect(registryVersion()).toBe(v);   // no churn: WP7 would rebuild its extension stack
});

test('every paper\'s thread list goes into the Query cache snapshot (ARCH §8.3)', () => {
  expect(isPersistedQueryKey(qk.threads(7))).toBe(false);
  entry.registerCommentsIntegrations();
  expect(isPersistedQueryKey(qk.threads(7))).toBe(true);
  expect(isPersistedQueryKey(qk.project(7))).toBe(false);
  resetCommentsIntegrationsForTests();
  expect(isPersistedQueryKey(qk.threads(7))).toBe(false);
});

test('批注 is for commenters and above, with a selection', () => {
  const when = addCommentMenuItem.when;
  expect(when({ hasSelection: true, role: 'commenter' })).toBe(true);
  expect(when({ hasSelection: true, role: 'owner' })).toBe(true);
  expect(when({ hasSelection: true, role: 'viewer' })).toBe(false);
  expect(when({ hasSelection: false, role: 'editor' })).toBe(false);
  expect(insertCommentMenubarItem.when!({ role: 'viewer', hasSelection: true })).toBe(false);
  expect(insertCommentMenubarItem.when!({ role: 'commenter', hasSelection: false })).toBe(true);
});

test('插入 → 批注 starts a draft in the current file\'s editor (the word at the cursor without a selection)', async () => {
  stubCommentsApi({ 'GET /api/projects/7/threads': { threads: [] } });
  let view: EditorView | null = null;
  const fx = await mountEditor('alpha beta gamma', { bus: fakeBus({ getView: () => view }) });
  view = fx.view;
  fx.view.dispatch({ selection: { anchor: 7 } });
  insertCommentMenubarItem.run(fx.ctx as EditorExtContext);
  expect(fx.view.state.field(draftField)).toEqual({ from: 6, to: 10, quotedText: 'beta' });
  expect(useComments.getState().panelOpen).toBe(true);
  fx.destroy();
});
