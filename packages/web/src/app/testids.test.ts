// testids.ts must be the ARCH §8.10 block verbatim (WP0 delivery 8).

import { describe, expect, it } from 'vitest';
import { readRepoFile } from './testing/files.ts';
import { T } from './testids.ts';

const arch = readRepoFile('docs/ARCHITECTURE.md');
const source = readRepoFile('packages/web/src/app/testids.ts');

describe('testids', () => {
  it('is the ARCH §8.10 code block verbatim', () => {
    const heading = arch.indexOf('### 8.10');
    const start = arch.indexOf('```ts\n', heading);
    const end = arch.indexOf('\n```', start + 1);
    const block = arch.slice(start + '```ts\n'.length, end);
    expect(source).toContain(block);
  });

  it('builds the parameterised ids', () => {
    expect(T.channel(3)).toBe('channel-3');
    expect(T.fileAvatar('main.tex', 2)).toBe('file-avatar-main.tex-2');
    expect(T.commit('0123456789abcdef0123456789abcdef01234567')).toBe('commit-0123456');
  });
});
