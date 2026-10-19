import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  attribute, commitMessage, commitSubject, gitBlobSha, gitRefusesPath, importStream, quoteImportPath, userIdentity,
} from './fastimport.ts';
import { gitEnv } from './git.ts';

async function collect(gen: AsyncGenerator<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const p of gen) parts.push(p);
  return Buffer.concat(parts).toString('utf8');
}

describe('gitBlobSha', () => {
  test('matches git hash-object for text, CJK and binary content', () => {
    for (const content of [Buffer.from(''), Buffer.from('hello\n'), Buffer.from('中文 “引号” \u{1F600}'), Buffer.from([0, 1, 2, 255, 0])]) {
      const expected = execFileSync('git', ['hash-object', '--stdin'], { input: content, env: { PATH: process.env.PATH ?? '' } })
        .toString().trim();
      expect(gitBlobSha(content)).toBe(expected);
    }
  });
});

describe('identities and messages', () => {
  test('uses the email when there is one, else <username>@users.labtex.invalid', () => {
    expect(userIdentity({ username: 'bob', displayName: 'Bob Li', email: 'bob@lab.org' })).toEqual({ name: 'Bob Li', email: 'bob@lab.org' });
    expect(userIdentity({ username: 'bob', displayName: 'Bob Li', email: null })).toEqual({ name: 'Bob Li', email: 'bob@users.labtex.invalid' });
    expect(userIdentity({ username: 'bob', displayName: 'Bob Li', email: '' }).email).toBe('bob@users.labtex.invalid');
  });

  test('strips what would break the author line or a trailer', () => {
    const id = userIdentity({ username: 'eve', displayName: 'Eve <evil>\nCo-authored-by: x', email: 'e<v>e@x.org\n' });
    expect(id.name).not.toMatch(/[<>\n]/);
    expect(id.email).toBe('eve@x.org');
    expect(userIdentity({ username: 'zh', displayName: '  ', email: null }).name).toBe('zh');
  });

  test('subject: label or "Snapshot", file count with plural', () => {
    expect(commitSubject(undefined, 3)).toBe('Snapshot: 3 files changed');
    expect(commitSubject('投稿版', 1)).toBe('投稿版: 1 file changed');
    expect(commitSubject('two\nlines', 2)).toBe('two lines: 2 files changed');
  });

  test('trailers form the last paragraph, trigger first', () => {
    expect(commitMessage('Snapshot: 3 files changed', 'idle', [{ name: 'Bob Li', email: 'bob@users.labtex.invalid' }])).toBe(
      'Snapshot: 3 files changed\n\nLabtex-Trigger: idle\nCo-authored-by: Bob Li <bob@users.labtex.invalid>\n');
  });
});

describe('attribute', () => {
  test('largest weight is the author; others with ≥ 1 % follow in descending weight', () => {
    const r = attribute(new Map([[1, 40], [2, 500], [3, 4], [4, 60], [5, 7]]));
    // total 611: 1 % = 6.11 → user 3 (4) is dropped, user 5 (7) stays
    expect(r).toEqual({ authorId: 2, coauthorIds: [4, 1, 5] });
  });

  test('ties are broken by user id; nobody → null', () => {
    expect(attribute(new Map([[9, 10], [3, 10]]))).toEqual({ authorId: 3, coauthorIds: [9] });
    expect(attribute(new Map())).toBeNull();
    expect(attribute(new Map([[1, 0]]))).toBeNull();
  });
});

describe('import stream', () => {
  test('paths are verbatim unless they start with a quote', () => {
    expect(quoteImportPath('a b/中文.tex')).toBe('a b/中文.tex');
    expect(quoteImportPath('"q".tex')).toBe('"\\"q\\".tex"');
    expect(quoteImportPath('x\\"y')).toBe('x\\"y');
  });

  test('data lengths are byte counts; deletes come before modifies', async () => {
    const s = await collect(importStream({
      ref: 'refs/heads/main', author: { name: 'A', email: 'a@x' }, committer: { name: 'labtex', email: 'l@x' }, time: 1700000000,
      message: '中文: 1 file changed\n', from: 'a'.repeat(40),
      modify: [{ path: '章节.tex', bytes: () => Buffer.from('é') }], delete: ['old file.tex'],
    }));
    expect(s).toBe([
      'commit refs/heads/main',
      'author A <a@x> 1700000000 +0000',
      'committer labtex <l@x> 1700000000 +0000',
      `data ${Buffer.byteLength('中文: 1 file changed\n')}`,
      '中文: 1 file changed',
      `from ${'a'.repeat(40)}`,
      'D old file.tex',
      'M 100644 inline 章节.tex',
      'data 2',
      'é',
      '',
      '',
    ].join('\n'));
  });
});

describe('gitRefusesPath', () => {
  // Names shared/paths.ts accepts. The expectation is not written down here: the local git decides.
  const NAMES = [
    '.git', '.GIT', '.Git', '.git.', '.git ', '.git. .', '.git:x', '.git::$INDEX_ALLOCATION', 'git~1', 'GIT~1',
    '.gitignore', '.gitattributes', '.gitmodules', '.gitx', '.git..x', '.git~1', ' .git', '..git', 'git', 'git~2', 'git~10', 'git~1x',
  ];

  test('agrees with git fast-import, for a segment anywhere in the path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'labtex-dotgit-'));
    try {
      const repo = join(dir, 'r.git');
      const env = gitEnv(dir);
      execFileSync('git', ['init', '--bare', '--quiet', repo], { env });
      for (const name of NAMES) {
        for (const path of [`${name}/f.tex`, `d/${name}`, `d/${name}/f.tex`]) {
          const stream = `commit refs/heads/t\ncommitter a <a@b> 0 +0000\ndata 1\nm\nM 100644 inline ${path}\ndata 1\nx\n\n`;
          const r = spawnSync('git', [`--git-dir=${repo}`, 'fast-import', '--quiet', '--force', '--date-format=raw'], { env, input: stream });
          expect({ path, refused: gitRefusesPath(path) }).toEqual({ path, refused: r.status !== 0 });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
