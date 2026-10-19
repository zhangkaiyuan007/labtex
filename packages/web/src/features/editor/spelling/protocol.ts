// Messages between the editor and the spelling Web Worker (spell.worker.ts). Requests carry an id; the
// worker answers each check / suggest with the same id. 'add' needs no answer.

export type SpellRequest =
  | { type: 'check'; id: number; words: string[] }
  | { type: 'suggest'; id: number; word: string }
  /** Words to accept from now on: the personal dictionary, "忽略", "加入个人词典". */
  | { type: 'add'; words: string[] }
  | { type: 'remove'; word: string };

export type SpellResponse =
  | { type: 'ready' }
  | { type: 'checked'; id: number; misspelled: string[] }
  | { type: 'suggestions'; id: number; suggestions: string[] }
  | { type: 'error'; id: number | null; message: string };
