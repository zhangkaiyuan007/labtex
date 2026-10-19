// Which local copies belong to which project, and deleting them (ARCH §5.5: `project.removed`).

import { afterEach, describe, expect, test, vi } from 'vitest';
import { memoryKeyValueStore } from '../../../app/kv.ts';
import {
  claimLocalFile, forgetLocalFiles, forgetLocalProject, localFileDbName, localFilesKey, pruneLocalFiles, rememberLocalFile,
} from './local.ts';

function stubIndexedDb() {
  const deleted: string[] = [];
  vi.stubGlobal('indexedDB', {
    deleteDatabase(name: string) {
      deleted.push(name);
      const req = {} as { onsuccess?: () => void };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });
  return deleted;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('local copies', () => {
  test('names are per user and file', () => {
    expect(localFileDbName(12, 5)).toBe('lt:12:file:5');
  });

  test('concurrent records are not lost; a project is forgotten with exactly its databases', async () => {
    const store = memoryKeyValueStore();
    const deleted = stubIndexedDb();
    await Promise.all([rememberLocalFile(3, 7, 1, store), rememberLocalFile(3, 7, 10, store), rememberLocalFile(3, 8, 2, store), rememberLocalFile(3, 7, 1, store)]);
    expect(await store.get(localFilesKey(3))).toEqual({ 7: [1, 10], 8: [2] });
    const ids = await forgetLocalProject(3, 7, [11], store);
    expect(ids.sort((a, b) => a - b)).toEqual([1, 10, 11]);
    expect(deleted.sort()).toEqual(['lt:3:file:1', 'lt:3:file:10', 'lt:3:file:11']);
    expect(await store.get(localFilesKey(3))).toEqual({ 8: [2] });
  });

  test('single deleted files', async () => {
    const store = memoryKeyValueStore();
    const deleted = stubIndexedDb();
    await rememberLocalFile(1, 4, 5, store);
    await rememberLocalFile(1, 4, 6, store);
    await forgetLocalFiles(1, 4, [5], store);
    expect(deleted).toEqual(['lt:1:file:5']);
    expect(await store.get(localFilesKey(1))).toEqual({ 4: [6] });
  });

  test('claiming: a copy of this paper (or a new one) may load; one recorded for another paper is deleted instead', async () => {
    const store = memoryKeyValueStore();
    const deleted = stubIndexedDb();
    await rememberLocalFile(1, 4, 5, store);
    expect(await claimLocalFile(1, 4, 5, store)).toBe(true);
    expect(await claimLocalFile(1, 4, 6, store)).toBe(true);
    expect(await store.get(localFilesKey(1))).toEqual({ 4: [5, 6] });
    // File 5 shows up in paper 9: an id handed out again (before migration 0300). Its copy is paper 4's.
    expect(await claimLocalFile(1, 9, 5, store)).toBe(false);
    expect(deleted).toEqual(['lt:1:file:5']);
    expect(await store.get(localFilesKey(1))).toEqual({ 4: [6], 9: [5] });
    // From now on it is paper 9's copy (the database is fresh).
    expect(await claimLocalFile(1, 9, 5, store)).toBe(true);
    expect(deleted).toEqual(['lt:1:file:5']);
  });

  test('pruning: copies of files gone from a fresh tree go; newer ids (created since) and open files stay', async () => {
    const store = memoryKeyValueStore();
    const deleted = stubIndexedDb();
    for (const id of [3, 5, 8, 12, 20]) await rememberLocalFile(1, 4, id, store);
    await rememberLocalFile(1, 7, 2, store);
    // The tree has 1, 5, 12 (newest 12): 3 and 8 were deleted; 20 is newer than the list; 8 is open.
    expect(await pruneLocalFiles(1, 4, [1, 5, 12], [8], store)).toEqual([3]);
    expect(deleted).toEqual(['lt:1:file:3']);
    expect(await store.get(localFilesKey(1))).toEqual({ 4: [5, 8, 12, 20], 7: [2] });
    expect(await pruneLocalFiles(1, 4, [], [], store)).toEqual([]);
  });
});
