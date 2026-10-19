// Registries through which features extend each other without importing each other (ARCH §8.4):
// WP2, WP8 and WP9 add editor extensions, selection menu items, toolbar buttons and menubar items that
// WP7 (editor) and WP3 (workspace layout) render; WP9 supplies two EditorBus methods that WP7's bus
// forwards to.
//
// Registration is keyed by id and idempotent: registering the same id again replaces the entry (module
// re-evaluation under HMR, or a feature re-registering after a settings change). Readers either take a
// snapshot (getX) or subscribe from React (useX), which re-renders when the registry changes.

import { useRef, useSyncExternalStore } from 'react';
import type {
  BusImplKey,
  EditorBus,
  EditorExtensionFactory,
  EditorMenuItem,
  MenubarItem,
  MenubarMenu,
  ToolbarItemComponent,
  ToolbarSlot,
} from './contracts.ts';

export interface RegisteredExtension { id: string; factory: EditorExtensionFactory }
export interface RegisteredToolbarItem { id: string; component: ToolbarItemComponent }
export interface RegisteredMenubarItem extends MenubarItem { menu: MenubarMenu }

const extensions = new Map<string, RegisteredExtension>();
const menuItems = new Map<string, EditorMenuItem>();
const toolbar: Record<ToolbarSlot, Map<string, RegisteredToolbarItem>> = {
  left: new Map(),
  right: new Map(),
  'pdf-toolbar-left': new Map(),
};
const menubar = new Map<string, RegisteredMenubarItem>();
const busImpls: { [K in BusImplKey]?: EditorBus[K] } = {};

// One version counter for everything: cheap, and readers cache their snapshot per version.
let version = 0;
const listeners = new Set<() => void>();
function changed() {
  version++;
  for (const l of [...listeners]) l();
}

export function subscribeRegistry(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function registryVersion(): number {
  return version;
}

// ---------------------------------------------------------------------------------------------------
// Registration (signatures fixed by ARCH §8.4)
// ---------------------------------------------------------------------------------------------------

export function registerEditorExtension(id: string, factory: EditorExtensionFactory): void {
  // Delete first so a replaced entry moves to the end: the newest registration decides precedence.
  extensions.delete(id);
  extensions.set(id, { id, factory });
  changed();
}

export function registerEditorMenuItem(item: EditorMenuItem): void {
  menuItems.delete(item.id);
  menuItems.set(item.id, item);
  changed();
}

export function registerToolbarItem(slot: ToolbarSlot, id: string, C: ToolbarItemComponent): void {
  const map = toolbar[slot];
  if (!map) throw new RangeError(`unknown toolbar slot: ${String(slot)}`);
  map.delete(id);
  map.set(id, { id, component: C });
  changed();
}

/** 顶栏菜单栏（DESIGN §2.4）：WP3 渲染，各 feature 往里加项。group 相同的项挨在一起，组间画分隔线 */
export function registerMenubarItem(menu: MenubarMenu, item: MenubarItem): void {
  const key = `${menu}\u0000${item.id}`;
  menubar.delete(key);
  menubar.set(key, { ...item, menu });
  changed();
}

export function registerBusImpl<K extends BusImplKey>(k: K, fn: EditorBus[K]): void {
  busImpls[k] = fn;
  changed();
}

// ---------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------

/** Extensions in registration order (WP7 builds the editor's extension stack from them). */
export function getEditorExtensions(): readonly RegisteredExtension[] {
  return [...extensions.values()];
}

export function getEditorMenuItems(): readonly EditorMenuItem[] {
  return [...menuItems.values()];
}

export function getToolbarItems(slot: ToolbarSlot): readonly RegisteredToolbarItem[] {
  return [...toolbar[slot].values()];
}

/**
 * Items of one top-bar menu, ordered by group, then by registration order within a group. Items whose
 * `when` returns false for `ctx` are left out (pass no ctx to get all of them).
 */
export function getMenubarItems(
  menu: MenubarMenu,
  ctx?: Parameters<NonNullable<MenubarItem['when']>>[0],
): readonly RegisteredMenubarItem[] {
  const items = [...menubar.values()].filter(i => i.menu === menu && (!ctx || !i.when || i.when(ctx)));
  // Array.prototype.sort is stable, so registration order survives within a group.
  return items.sort((a, b) => a.group - b.group);
}

/** Splits menu items into runs of equal group; the renderer draws a separator between runs. */
export function groupMenubarItems<T extends { group: number }>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last && last[0]!.group === item.group) last.push(item);
    else out.push([item]);
  }
  return out;
}

export function getBusImpl<K extends BusImplKey>(k: K): EditorBus[K] | undefined {
  return busImpls[k];
}

// ---------------------------------------------------------------------------------------------------
// React bindings
// ---------------------------------------------------------------------------------------------------

/**
 * Subscribes a component to one view of the registry. getSnapshot must return the same value until
 * something changed, so the derived array is cached per (registry version, key).
 */
function useRegistrySnapshot<T>(key: string, read: () => T): T {
  const cache = useRef<{ version: number; key: string; value: T } | null>(null);
  const getSnapshot = () => {
    const c = cache.current;
    if (c && c.version === version && c.key === key) return c.value;
    const value = read();
    cache.current = { version, key, value };
    return value;
  };
  return useSyncExternalStore(subscribeRegistry, getSnapshot, getSnapshot);
}

export function useToolbarItems(slot: ToolbarSlot): readonly RegisteredToolbarItem[] {
  return useRegistrySnapshot(`toolbar:${slot}`, () => getToolbarItems(slot));
}

export function useMenubarItems(menu: MenubarMenu): readonly RegisteredMenubarItem[] {
  return useRegistrySnapshot(`menubar:${menu}`, () => getMenubarItems(menu));
}

export function useEditorMenuItems(): readonly EditorMenuItem[] {
  return useRegistrySnapshot('menu', getEditorMenuItems);
}

export function useEditorExtensions(): readonly RegisteredExtension[] {
  return useRegistrySnapshot('extensions', getEditorExtensions);
}

/** Test helper: forgets every registration. Not for application code. */
export function resetRegistryForTests(): void {
  extensions.clear();
  menuItems.clear();
  for (const m of Object.values(toolbar)) m.clear();
  menubar.clear();
  for (const k of Object.keys(busImpls) as BusImplKey[]) delete busImpls[k];
  changed();
}
