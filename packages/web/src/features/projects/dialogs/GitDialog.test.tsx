// GitDialog (DESIGN §2.12.1): the folder name the clone command suggests.

import { describe, expect, test } from 'vitest';
import { cloneDirName } from './GitDialog.tsx';

describe('cloneDirName', () => {
  test('keeps letters, digits, CJK, - and _; other runs become one dash; never empty', () => {
    expect(cloneDirName('ACL 2027: Robust Grasping', 3)).toBe('ACL-2027-Robust-Grasping');
    expect(cloneDirName('  机器人抓取 / 初稿 ', 3)).toBe('机器人抓取-初稿');
    expect(cloneDirName('***', 7)).toBe('paper-7');
    expect(cloneDirName('x'.repeat(60), 1)).toHaveLength(40);
  });
});
