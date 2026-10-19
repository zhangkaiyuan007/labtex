import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { openDb } from '../db/db.ts';
import { blobPath } from './files.ts';
import { runCli } from './main.ts';
import { makeTestData, testIo, type TestData } from './test-data.ts';
import { verifyDataDir } from './verify.ts';

let t: TestData;
beforeEach(async () => {
  t = await makeTestData();
});
afterEach(() => t.cleanup());

const verify = (full = true) => verifyDataDir({ dataDir: t.dataDir, io: testIo(), full });
const byName = async (full = true) => Object.fromEntries((await verify(full)).map(r => [r.name, r]));
const sql = (s: string, ...p: Array<string | number | Uint8Array>) => {
  const db = openDb(join(t.dataDir, 'labtex.db'));
  try {
    db.run(s, ...p);
  } finally {
    db.close();
  }
};

describe('labtex verify', () => {
  test('passes on consistent data, replaying the unmerged updates', async () => {
    const results = await verify();
    expect(results.map(r => [r.name, r.status])).toEqual([
      ['database integrity', 'ok'], ['foreign keys', 'ok'], ['migrations', 'ok'],
      ['documents', 'ok'], ['blobs', 'ok'], ['git repositories', 'ok'],
    ]);
    const r = Object.fromEntries(results.map(x => [x.name, x.detail]));
    expect(r.documents).toContain('2 unmerged update(s) in 1 replayed');
    expect(r.blobs).toMatch(/^2 referenced; sha256 recomputed for 2 \(all\)/);
    expect(r['git repositories']).toContain('2 repositories; 2 commit(s)');
  });

  test('without --full, recomputes the sha256 of at least one blob', async () => {
    expect((await byName(false)).blobs!.detail).toMatch(/sha256 recomputed for 1$/);
  });

  test('exit code 0 and a table through the CLI; 1 on a failure', async () => {
    const io = testIo();
    expect(await runCli(['verify', '--data-dir', t.dataDir, '--full'], io)).toBe(0);
    expect(io.stdout.join('')).toMatch(/OK +documents/);

    sql(`UPDATE doc_state SET text = 'tampered' WHERE file_id = ?`, t.mainFileId);
    const io2 = testIo();
    expect(await runCli(['verify', '--data-dir', t.dataDir, '--json'], io2)).toBe(1);
    const out = JSON.parse(io2.stdout.join('')) as { ok: boolean; checks: Array<{ name: string; status: string }> };
    expect(out.ok).toBe(false);
    expect(out.checks.find(c => c.name === 'documents')!.status).toBe('fail');
  });

  test('doc_state.text that is not what ystate holds, and hashes that disagree, are failures', async () => {
    sql(`UPDATE doc_state SET text = 'tampered' WHERE file_id = ?`, t.mainFileId);
    sql(`UPDATE files SET content_hash = ? WHERE path = 'chapters/intro.tex'`, 'f'.repeat(64));
    const docs = (await byName()).documents!;
    expect(docs.status).toBe('fail');
    expect(docs.problems!.join('\n')).toMatch(/main\.tex.*ystate and doc_state\.text differ/);
    expect(docs.problems!.join('\n')).toMatch(/main\.tex.*sha256\(doc_state\.text\) is not doc_state\.text_hash/);
    expect(docs.problems!.join('\n')).toMatch(/intro\.tex.*files\.content_hash is not doc_state\.text_hash/);
  });

  test('an unmerged update whose dependencies were never stored is a failure', async () => {
    // Two edits by another client; only the second, which builds on the first, reaches doc_updates.
    const other = new Y.Doc();
    const updates: Uint8Array[] = [];
    other.on('update', (u: Uint8Array) => updates.push(u));
    other.getText('content').insert(0, 'a');
    other.getText('content').insert(1, 'b');
    sql('INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?, ?, NULL, 0)', t.mainFileId, updates[1]!);
    const docs = (await byName()).documents!;
    expect(docs.status).toBe('fail');
    expect(docs.problems!.join('\n')).toMatch(/depend on changes that are not stored/);
  });

  test('a text file without doc_state is a failure', async () => {
    sql(`DELETE FROM doc_state WHERE file_id = ?`, t.mainFileId);
    sql(`DELETE FROM doc_updates WHERE file_id = ?`, t.mainFileId);
    expect((await byName()).documents!.problems!.join('\n')).toMatch(/main\.tex.*text file without doc_state/);
  });

  test('blobs: missing and altered files are failures', async () => {
    const [figure, attachment] = t.blobHashes as [string, string];
    rmSync(blobPath(join(t.dataDir, 'blobs'), figure));
    const altered = blobPath(join(t.dataDir, 'blobs'), attachment);
    chmodSync(altered, 0o640);
    writeFileSync(altered, 'attachment bytes, not a project filX');   // same size, other content
    const blobs = (await byName()).blobs!;
    expect(blobs.status).toBe('fail');
    expect(blobs.problems).toEqual(expect.arrayContaining([
      expect.stringMatching(new RegExp(`^${figure}: missing`)),
      expect.stringMatching(new RegExp(`^${attachment}: content hashes to [0-9a-f]{64}$`)),
    ]));
  });

  test('blobs: a row nothing refers to whose file GC already removed only warns', async () => {
    sql(`INSERT INTO blobs(hash, size, mime, created_at) VALUES (?, 3, NULL, 0)`, 'e'.repeat(64));
    const blobs = (await byName()).blobs!;
    expect(blobs.status).toBe('warn');
    expect(blobs.problems).toEqual([expect.stringMatching(new RegExp(`^${'e'.repeat(64)}: a blobs row nothing refers to`))]);

    // The same for a row a file does refer to is a failure.
    rmSync(blobPath(join(t.dataDir, 'blobs'), t.blobHashes[0]!));
    expect((await byName()).blobs!.status).toBe('fail');
  });

  test('git: a commit the database indexes but the repository lacks, and a broken repository', async () => {
    sql(`UPDATE history_state SET head_sha = ? WHERE project_id = ?`, 'a'.repeat(40), t.projectId);
    let g = (await byName())['git repositories']!;
    expect(g.status).toBe('fail');
    expect(g.problems!.join('\n')).toContain(`commit ${'a'.repeat(40)} is in the database but not in the repository`);

    // A ref pointing at a commit that is not there: fsck --connectivity-only reports it.
    writeFileSync(join(t.dataDir, 'git', `${t.projectId}.git`, 'refs', 'heads', 'broken'), `${'b'.repeat(40)}\n`);
    g = (await byName())['git repositories']!;
    expect(g.problems!.join('\n')).toMatch(/git fsck failed/);
  });

  test('migrations: a database migrated by a newer labtex is a warning', async () => {
    sql(`INSERT INTO schema_migrations(name, sha256, applied_at) VALUES ('9999-future.sql', 'x', 0)`);
    const m = (await byName()).migrations!;
    expect(m.status).toBe('warn');
    expect(m.problems).toEqual(['9999-future.sql']);
  });
});
