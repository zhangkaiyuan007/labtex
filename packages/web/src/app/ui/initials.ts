// Avatar initials (DESIGN §4.4): a name with Chinese characters shows its last one or two of them
// (张三 → 三 / 张三, 欧阳娜娜 → 娜 / 娜娜) so people with the same surname differ; a Latin name shows the
// initials of its first two words in upper case (Alice Chen → A / AC).

const HAN = /\p{Script=Han}/u;

export function avatarInitials(name: string, count: 1 | 2): string {
  const trimmed = name.trim();
  if (trimmed === '') return '?';
  const chars = Array.from(trimmed);
  const han = chars.filter(c => HAN.test(c));
  if (han.length > 0) return han.slice(-count).join('');
  const words = trimmed.split(/[\s._-]+/u).filter(w => w !== '');
  const firsts = words.map(w => Array.from(w)[0]!).filter(c => /[\p{L}\p{N}]/u.test(c));
  const picked = firsts.length > 0 ? firsts.slice(0, count) : [chars[0]!];
  return picked.join('').toLocaleUpperCase();
}

/** Characters per size (DESIGN §4.4 table): one up to 24px, two from 32px. */
export function initialsCount(size: number): 1 | 2 {
  return size >= 32 ? 2 : 1;
}
