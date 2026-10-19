// 个人词典 (DESIGN §2.9; ARCH #9–11): a small dialog — an input on top to add a word, then the words, each
// row 32 high with ✕ on the right. Words are what the spell checker accepts as single tokens: 1–64
// characters, no spaces (the path-parameter rule of PUT /api/me/dictionary/:word).
//
// After adding, the editors of every tab drop the squiggles at once (DESIGN §2.4): WP7's spelling client
// listens on SPELLING_CHANNEL (app/browser-keys.ts) for a SpellingMessage. A removed word is picked up when
// an editor next loads the dictionary.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, apiWith } from '../../../app/api.ts';
import { SPELLING_CHANNEL, type SpellingMessage } from '../../../app/browser-keys.ts';
import { qk } from '../../../app/query.ts';
import { Button, Dialog, IconButton, Input, Skeleton, toast } from '../../../app/ui/index.ts';
import { FieldError } from '../shared/controls.tsx';
import { messageOf } from '../shared/errors.ts';

/** The rule of the :word path parameter (shared/routes.ts): 1–64 characters, no whitespace or controls. */
export function dictionaryWordError(word: string): string | null {
  if (word.length === 0) return '请输入单词';
  if (word.length > 64) return '最多 64 个字符';
  if (/[\p{Cc}\s]/u.test(word)) return '一次加一个词，不能有空格';
  return null;
}

/** Tells the editors (this tab and the others) that `word` is now accepted. */
function announceLearned(word: string): void {
  if (typeof BroadcastChannel !== 'function') return;
  const ch = new BroadcastChannel(SPELLING_CHANNEL);
  ch.postMessage({ type: 'learned', word } satisfies SpellingMessage);
  ch.close();
}

const byWord = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function DictionaryDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [word, setWord] = useState('');
  const [error, setError] = useState<string | null>(null);
  const words = useQuery({
    queryKey: qk.dictionary(),
    queryFn: async ({ signal }): Promise<string[]> => (await apiWith('GET /api/me/dictionary', {}, { signal })).words,
  });

  const add = useMutation({
    mutationFn: (w: string) => api('PUT /api/me/dictionary/:word', { word: w }),
    onSuccess: (_res, w) => {
      qc.setQueryData<string[]>(qk.dictionary(), list => (list?.includes(w) ? list : [...(list ?? []), w].sort(byWord)));
      announceLearned(w);
      setWord('');
    },
    onError: err => setError(messageOf(err)),
  });
  const remove = useMutation({
    mutationFn: (w: string) => api('DELETE /api/me/dictionary/:word', { word: w }),
    onSuccess: (_res, w) => qc.setQueryData<string[]>(qk.dictionary(), list => list?.filter(x => x !== w)),
    onError: err => toast({ message: messageOf(err), kind: 'error' }),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const w = word.trim().normalize('NFC');
    const err = dictionaryWordError(w);
    setError(err);
    if (!err) add.mutate(w);
  };

  return (
    <Dialog open size="sm" title="个人词典" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>完成</Button>}>
      <form className="lt-dictionary-add" onSubmit={submit} noValidate>
        <Input aria-label="添加单词" placeholder="添加单词" value={word} invalid={error !== null} onChange={e => setWord(e.target.value)} />
        <Button type="submit" loading={add.isPending}>添加</Button>
      </form>
      {error && <FieldError>{error}</FieldError>}
      {words.isPending ? (
        <Skeleton lines={3} label="正在加载词典" />
      ) : words.isError ? (
        <p className="lt-pageshell-note" role="alert">{messageOf(words.error)}</p>
      ) : words.data.length === 0 ? (
        <p className="lt-dictionary-empty">词典是空的。拼写检查标出的词，可以在编辑器里右键加进来，也可以在这里添加。</p>
      ) : (
        <ul className="lt-dictionary-list" aria-label="词典里的词">
          {words.data.map(w => (
            <li key={w} className="lt-dictionary-item">
              <span className="lt-dictionary-word">{w}</span>
              <IconButton size="xs" label={`删除 ${w}`} icon={<X />} onClick={() => remove.mutate(w)} disabled={remove.isPending && remove.variables === w} />
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
