// `labtex verify [--full]` (ARCH §10.6): checks that a dataDir is internally consistent, so a backup restore,
// a disk problem or a bug in a module shows up before anybody depends on the data.
//
//   database        PRAGMA integrity_check, foreign_key_check, migration state
//   documents       every text file has a doc_state row; its ystate decodes to doc_state.text, whose sha256 is
//                   text_hash and equals files.content_hash (core writes all three in one transaction, §5.4);
//                   the unmerged doc_updates after last_seq replay without missing dependencies
//   blobs           every blob the database references is on disk with the right size; the sha256 of 1 %
//                   of them (all with --full) is recomputed. A `blobs` row that no file and no attachment refers
//                   to and that has no file is only a warning: GC unlinks the file before it deletes the row
//   git             `git fsck --connectivity-only` per repository; every history_state.head_sha and
//                   history_commits sha exists in its repository

import { randomInt } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { YDOC_TEXT } from '@labtex/shared';
import * as Y from 'yjs';
import type { SqliteDb } from '../db/db.ts';
import { readMigrations } from '../db/migrate.ts';
import { sha256hex } from '../storage/blobs.ts';
import { capProblems, fail, ok, warn, type CheckResult } from './checks.ts';
import { openExisting, pendingMigrations, unknownMigrations, type CliIo } from './context.ts';
import { blobPath, sha256File, walkBlobs } from './files.ts';
import { listRepos, runGit } from './git.ts';

export interface VerifyOptions {
  dataDir: string;
  io: CliIo;
  /** Recompute the sha256 of every blob instead of a 1 % sample. */
  full: boolean;
}

/** Fraction of blobs whose sha256 is recomputed without --full (at least one when there are any). */
export const BLOB_SAMPLE_RATE = 0.01;

export async function verifyDataDir(o: VerifyOptions): Promise<CheckResult[]> {
  const db = openExisting(o.dataDir, o.io);
  try {
    const results = [...checkDatabase(db), checkDocuments(db), await checkBlobs(db, o.dataDir, o.full)];
    results.push(await checkGit(db, o.dataDir));
    return results;
  } finally {
    db.close();
  }
}

function checkDatabase(db: SqliteDb): CheckResult[] {
  const out: CheckResult[] = [];
  const integrity = db.all<{ integrity_check: string }>('PRAGMA integrity_check').map(r => r.integrity_check);
  out.push(integrity.length === 1 && integrity[0] === 'ok'
    ? ok('database integrity', 'integrity_check: ok')
    : fail('database integrity', 'integrity_check reported problems', capProblems(integrity)));

  const fk = db.all<{ table: string; rowid: number | null; parent: string; fkid: number }>('PRAGMA foreign_key_check');
  out.push(fk.length === 0
    ? ok('foreign keys', 'foreign_key_check: no violations')
    : fail('foreign keys', `${fk.length} violation(s)`, capProblems(fk.map(v => `${v.table} rowid ${v.rowid ?? '?'} → ${v.parent}`))));

  const pending = pendingMigrations(db);
  const onDisk = new Set(readMigrations().map(f => f.name));
  const unknown = unknownMigrations(db);
  if (unknown.length > 0) {
    out.push(warn('migrations', 'the database was migrated by a newer labtex than this checkout (labtex refuses to write to it; RUNBOOK 附录 B.1)', unknown));
  } else if (pending.length > 0) {
    out.push(warn('migrations', `${pending.length} pending; core applies them at its next start`, pending));
  } else {
    out.push(ok('migrations', `${onDisk.size} applied, none pending`));
  }
  return out;
}

interface DocRow {
  file_id: number; ystate: Uint8Array; text: string; text_hash: string; last_seq: number;
  path: string; project_id: number; content_hash: string | null; size: number;
}

function checkDocuments(db: SqliteDb): CheckResult {
  const problems: string[] = [];
  for (const f of db.all<{ id: number; project_id: number; path: string }>(
    `SELECT f.id, f.project_id, f.path FROM files f LEFT JOIN doc_state d ON d.file_id = f.id
     WHERE f.kind = 'text' AND d.file_id IS NULL ORDER BY f.id`)) {
    problems.push(`project ${f.project_id} ${f.path} (file ${f.id}): text file without doc_state`);
  }
  for (const f of db.all<{ id: number; kind: string }>(
    `SELECT f.id, f.kind FROM doc_state d JOIN files f ON f.id = d.file_id WHERE f.kind <> 'text'`)) {
    problems.push(`file ${f.id}: doc_state row for a ${f.kind} file`);
  }

  const ids = db.all<{ file_id: number }>('SELECT file_id FROM doc_state ORDER BY file_id').map(r => r.file_id);
  let replayed = 0;
  let withUpdates = 0;
  for (const id of ids) {
    // One row at a time: ystate blobs of a whole database need not fit in memory together.
    const r = db.get<DocRow>(
      `SELECT d.file_id, d.ystate, d.text, d.text_hash, d.last_seq, f.path, f.project_id, f.content_hash, f.size
       FROM doc_state d JOIN files f ON f.id = d.file_id WHERE d.file_id = ?`, id);
    if (!r) continue;
    const where = `project ${r.project_id} ${r.path} (file ${r.file_id})`;
    const doc = new Y.Doc({ gc: true });
    try {
      try {
        Y.applyUpdate(doc, r.ystate);
      } catch (err) {
        problems.push(`${where}: ystate does not decode (${(err as Error).message})`);
        continue;
      }
      if (doc.getText(YDOC_TEXT).toString() !== r.text) problems.push(`${where}: ystate and doc_state.text differ`);
      const hash = sha256hex(r.text);
      if (hash !== r.text_hash) problems.push(`${where}: sha256(doc_state.text) is not doc_state.text_hash`);
      if (r.content_hash !== r.text_hash) problems.push(`${where}: files.content_hash is not doc_state.text_hash`);
      if (r.size !== Buffer.byteLength(r.text, 'utf8')) problems.push(`${where}: files.size is not the UTF-8 length of the text`);

      const updates = db.all<{ seq: number; payload: Uint8Array }>(
        'SELECT seq, payload FROM doc_updates WHERE file_id = ? AND seq > ? ORDER BY seq', r.file_id, r.last_seq);
      if (updates.length > 0) withUpdates++;
      for (const u of updates) {
        try {
          Y.applyUpdate(doc, u.payload);
          replayed++;
        } catch (err) {
          problems.push(`${where}: doc_updates seq ${u.seq} does not apply (${(err as Error).message})`);
          break;
        }
      }
      // Updates whose dependencies are missing are parked instead of applied: the text core would load is
      // missing those edits.
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        problems.push(`${where}: unmerged doc_updates depend on changes that are not stored`);
      }
    } finally {
      doc.destroy();
    }
  }
  const detail = `${ids.length} document(s); ${replayed} unmerged update(s) in ${withUpdates} replayed`;
  return problems.length === 0 ? ok('documents', detail) : fail('documents', `${problems.length} problem(s) in ${detail}`, capProblems(problems));
}

/** `n` distinct random elements of `items` (all of them when n ≥ length). */
function sample<T>(items: readonly T[], n: number): T[] {
  const a = [...items];
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + randomInt(a.length - i);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.slice(0, k);
}

async function checkBlobs(db: SqliteDb, dataDir: string, full: boolean): Promise<CheckResult> {
  const root = join(dataDir, 'blobs');
  // Expected size per referenced hash, from whichever table knows it.
  const expected = new Map<string, number>();
  for (const r of db.all<{ h: string; size: number }>(
    `SELECT hash AS h, size FROM blobs
     UNION ALL SELECT blob_hash, size FROM files WHERE blob_hash IS NOT NULL
     UNION ALL SELECT blob_hash, size FROM message_attachments`)) {
    if (!expected.has(r.h)) expected.set(r.h, r.size);
  }
  // What GC keeps (projects/gc.ts); any other row is on its way out.
  const inUse = new Set(db.all<{ h: string }>(
    'SELECT blob_hash AS h FROM files WHERE blob_hash IS NOT NULL UNION SELECT blob_hash FROM message_attachments').map(r => r.h));

  const problems: string[] = [];
  const warnings: string[] = [];
  const present: string[] = [];
  for (const [hash, size] of expected) {
    const path = blobPath(root, hash);
    let actual: number;
    try {
      actual = statSync(path).size;
    } catch {
      if (inUse.has(hash)) problems.push(`${hash}: missing from ${root}`);
      else warnings.push(`${hash}: a blobs row nothing refers to, without its file (GC was removing it; its next run deletes the row)`);
      continue;
    }
    if (actual !== size) problems.push(`${hash}: ${actual} bytes on disk, the database says ${size}`);
    present.push(hash);
  }

  const n = full ? present.length : Math.min(present.length, Math.max(1, Math.ceil(present.length * BLOB_SAMPLE_RATE)));
  const checked = sample(present, n);
  for (const hash of checked) {
    const actual = await sha256File(blobPath(root, hash));
    if (actual !== hash) problems.push(`${hash}: content hashes to ${actual}`);
  }

  let unreferenced = 0;
  for (const b of walkBlobs(root)) if (!expected.has(b.hash)) unreferenced++;
  const detail = `${expected.size} referenced; sha256 recomputed for ${checked.length}${full ? ' (all)' : ''}` +
    (unreferenced > 0 ? `; ${unreferenced} unreferenced file(s) on disk (compile snapshots, removed by GC)` : '');
  if (problems.length > 0) return fail('blobs', `${problems.length} problem(s); ${detail}`, capProblems([...problems, ...warnings]));
  if (warnings.length > 0) return warn('blobs', detail, capProblems(warnings));
  return ok('blobs', detail);
}

async function checkGit(db: SqliteDb, dataDir: string): Promise<CheckResult> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const repos = new Map(listRepos(dataDir).map(r => [r.projectId, r.path]));
  const projects = new Set(db.all<{ id: number }>('SELECT id FROM projects').map(r => r.id));

  for (const [projectId, path] of repos) {
    if (!projects.has(projectId)) warnings.push(`${path}: no such project (left over from a purge?)`);
    let fsck;
    try {
      fsck = await runGit(['fsck', '--connectivity-only', '--no-progress'], { dataDir, cwd: path });
    } catch (err) {
      return fail('git repositories', (err as Error).message);
    }
    if (fsck.code !== 0) problems.push(`${path}: git fsck failed: ${firstLine(fsck.stderr || fsck.stdout)}`);
  }

  // Commits the database refers to must exist in the repository.
  const wanted = new Map<number, Set<string>>();
  const want = (projectId: number, sha: string) => {
    let s = wanted.get(projectId);
    if (!s) wanted.set(projectId, (s = new Set()));
    s.add(sha);
  };
  for (const r of db.all<{ project_id: number; head_sha: string }>('SELECT project_id, head_sha FROM history_state WHERE head_sha IS NOT NULL')) want(r.project_id, r.head_sha);
  for (const r of db.all<{ project_id: number; sha: string }>('SELECT project_id, sha FROM history_commits')) want(r.project_id, r.sha);
  let commits = 0;
  for (const [projectId, shas] of wanted) {
    const path = repos.get(projectId);
    if (!path) {
      problems.push(`project ${projectId}: the database has history but ${join(dataDir, 'git', `${projectId}.git`)} does not exist`);
      continue;
    }
    commits += shas.size;
    const r = await runGit(['cat-file', '--batch-check'], { dataDir, cwd: path, input: [...shas].map(s => `${s}^{commit}\n`).join('') });
    const missing = r.stdout.split('\n').filter(l => l.endsWith(' missing')).map(l => l.slice(0, 40));
    if (r.code !== 0) problems.push(`${path}: git cat-file failed: ${firstLine(r.stderr)}`);
    for (const sha of missing) problems.push(`project ${projectId}: commit ${sha} is in the database but not in the repository`);
  }

  const detail = `${repos.size} repositor${repos.size === 1 ? 'y' : 'ies'}; ${commits} commit(s) referenced by the database`;
  if (problems.length > 0) return fail('git repositories', `${problems.length} problem(s); ${detail}`, capProblems([...problems, ...warnings]));
  if (warnings.length > 0) return warn('git repositories', detail, capProblems(warnings));
  return ok('git repositories', `${detail}; fsck clean, all present`);
}

function firstLine(s: string): string {
  return s.trim().split('\n')[0] ?? '';
}
