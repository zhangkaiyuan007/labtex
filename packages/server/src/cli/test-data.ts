// Test-only: a dataDir with every kind of data the operations CLI handles, built the way the modules would
// leave it — users and sessions, a channel, a project with text and binary files (doc_state rows, a durable
// blob), unmerged doc_updates after the merge point, an attachment blob, and a git repository whose commits
// history_state / history_commits point at. Used by the backup, verify and doctor tests.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { openDb, type SqliteDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { FsBlobStore } from '../storage/blobs.ts';
import { insertChannel, insertProject, insertUser } from '../testing/factories.ts';
import { gitEnv } from './git.ts';
import type { CliIo } from './context.ts';

export interface TestData {
  root: string;
  dataDir: string;
  projectId: number;
  emptyProjectId: number;
  mainFileId: number;
  headSha: string;
  /** Hashes of the durable blobs (figure, attachment). */
  blobHashes: string[];
  cleanup(): void;
}

/** A CliIo for in-process runCli calls: output is captured, the uid is the current one. */
export function testIo(over: Partial<CliIo> & { stdin?: string } = {}): CliIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    out: s => void stdout.push(s),
    err: s => void stderr.push(s),
    readStdin: () => Promise.resolve(over.stdin ?? ''),
    env: {},
    cwd: process.cwd(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    ...over,
    stdout,
    stderr,
  };
}

/** A PNG-ish binary that is not valid UTF-8, so it is stored as a blob. */
const FIGURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]);
export const MAIN_TEX = '\\documentclass{article}\n\\begin{document}\nHello, labtex.\n\\end{document}\n';

function git(args: string[], cwd: string, input?: string): string {
  return execFileSync('git', args, { cwd, env: gitEnv(null), input, encoding: 'utf8' }).trim();
}

/** One commit of `files` on refs/heads/main via fast-import (what the history module writes, §7.4). */
function commit(repo: string, files: Record<string, string>, message: string, parent: boolean, at: number): string {
  const sec = Math.floor(at / 1000);
  let stream = 'commit refs/heads/main\n' +
    `author Alice <alice@users.labtex.invalid> ${sec} +0000\n` +
    `committer labtex <labtex@localhost.invalid> ${sec} +0000\n` +
    `data ${Buffer.byteLength(message)}\n${message}\n` +
    (parent ? 'from refs/heads/main^0\n' : '');
  for (const [path, text] of Object.entries(files)) {
    stream += `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`;
  }
  git(['fast-import', '--quiet', '--date-format=raw'], repo, stream);
  return git(['rev-parse', 'refs/heads/main'], repo);
}

/** Yjs updates that append `text` to a document whose state is `ystate`. */
export function appendUpdates(ystate: Uint8Array, texts: string[]): Uint8Array[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, ystate);
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  for (const t of texts) {
    const ytext = doc.getText('content');
    ytext.insert(ytext.length, t);
  }
  doc.destroy();
  return updates;
}

export async function makeTestData(): Promise<TestData> {
  const root = mkdtempSync(join(tmpdir(), 'labtex-cli-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { mode: 0o750 });
  for (const [d, m] of [['git', 0o700], ['git-home', 0o700], ['tmp', 0o700]] as const) mkdirSync(join(dataDir, d), { mode: m });

  const db = openDb(join(dataDir, 'labtex.db'));
  try {
    migrate(db);
    const blobs = new FsBlobStore({ dataDir, db });
    await blobs.init();
    const alice = insertUser(db, { username: 'alice', displayName: 'Alice', siteRole: 'admin' });
    const channel = insertChannel(db, alice.id, { name: 'acl-2027' });
    const project = await insertProject(db, alice.id, {
      channelId: channel.id, name: '主稿 v3', blobs,
      files: { 'main.tex': MAIN_TEX, 'chapters/intro.tex': 'Intro.\n', 'figures/plot.png': FIGURE },
    });
    const empty = await insertProject(db, alice.id, { channelId: channel.id, name: 'empty', files: { 'main.tex': 'x' } });
    const mainFileId = project.mainFileId!;

    // Two edits after the merge point, as onChange writes them (§5.4); doc_state is untouched until a store.
    const st = db.get<{ ystate: Uint8Array }>('SELECT ystate FROM doc_state WHERE file_id = ?', mainFileId)!;
    for (const u of appendUpdates(st.ystate, ['% one\n', '% two\n'])) {
      db.run('INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?, ?, ?, ?)', mainFileId, u, alice.id, Date.now());
    }

    const attachment = await blobs.put(new TextEncoder().encode('attachment bytes, not a project file'), { durable: true, mime: 'text/plain' });
    db.run(`INSERT INTO message_attachments(message_id, blob_hash, filename, mime, size, uploaded_by, created_at)
            VALUES (NULL, ?, 'notes.txt', 'text/plain', ?, ?, ?)`, attachment.hash, attachment.size, alice.id, Date.now());

    // History: two commits in the project's repository, indexed in the database; an empty repository too.
    const repo = join(dataDir, 'git', `${project.id}.git`);
    git(['init', '--quiet', '--bare', '-b', 'main', repo], dataDir);
    const now = Date.now();
    const first = commit(repo, { 'main.tex': MAIN_TEX }, 'Import: 1 file changed', false, now - 60_000);
    const second = commit(repo, { 'chapters/intro.tex': 'Intro.\n' }, 'Snapshot: 1 file changed', true, now);
    insertHistory(db, project.id, alice.id, [[first, null, now - 60_000], [second, first, now]]);
    git(['init', '--quiet', '--bare', '-b', 'main', join(dataDir, 'git', `${empty.id}.git`)], dataDir);
    // core runs git with umask 0077 (§3.1); the test process's umask is usually 0022.
    for (const id of [project.id, empty.id]) chmodSync(join(dataDir, 'git', `${id}.git`), 0o700);

    const figure = project.files.find(f => f.path === 'figures/plot.png')!;
    return {
      root, dataDir, projectId: project.id, emptyProjectId: empty.id, mainFileId, headSha: second,
      blobHashes: [figure.contentHash!, attachment.hash],
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } finally {
    db.close();
  }
}

function insertHistory(db: SqliteDb, projectId: number, authorId: number, commits: Array<[sha: string, parent: string | null, at: number]>): void {
  for (const [sha, parent, at] of commits) {
    db.run(`INSERT INTO history_commits(project_id, sha, parent_sha, author_id, trigger, message, files_changed, additions, deletions, created_at)
            VALUES (?, ?, ?, ?, 'idle', 'Snapshot', 1, 1, 0, ?)`, projectId, sha, parent, authorId, at);
  }
  db.run(`INSERT INTO history_state(project_id, head_sha) VALUES (?, ?)`, projectId, commits.at(-1)![0]);
}
