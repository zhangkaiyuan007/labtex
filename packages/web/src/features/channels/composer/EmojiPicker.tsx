// The emoji picker behind the composer's 😊 button: the static table (emoji.json) by category, with a
// filter field. No dependency, no remote images (ARCH §1.4).

import { useMemo, useState } from 'react';
import { Input } from '../../../app/ui/Input.tsx';
import { EMOJI, EMOJI_CATEGORIES, searchEmoji } from '../emoji.ts';

export function EmojiPicker({ onPick }: { onPick(emoji: string): void }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    if (q.trim() !== '') return [{ name: '搜索结果', items: searchEmoji(q, 48) }];
    return EMOJI_CATEGORIES.map(name => ({ name, items: EMOJI.filter(e => e.c === name) }));
  }, [q]);
  return (
    <div className="lt-emoji-picker">
      <Input size="md" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索表情" aria-label="搜索表情" />
      <div className="lt-emoji-groups">
        {groups.map(g => (
          <section key={g.name} aria-label={g.name}>
            <h3 className="lt-emoji-group-title">{g.name}</h3>
            <div className="lt-emoji-grid">
              {g.items.map(e => (
                <button key={e.e} type="button" className="lt-emoji-cell" title={`:${e.n}: ${e.k}`} aria-label={e.k.split(' ')[0] ?? e.n}
                        onClick={() => onPick(e.e)}>
                  {e.e}
                </button>
              ))}
            </div>
          </section>
        ))}
        {groups.every(g => g.items.length === 0) && <p className="lt-emoji-empty">没有找到</p>}
      </div>
    </div>
  );
}
