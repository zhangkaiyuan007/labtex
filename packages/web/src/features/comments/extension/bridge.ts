// One ViewBridge per editor the comments extension is part of: the plugins write to it, the review
// column (a React root inside the editor's scrollDOM) subscribes to it and reads the editor state through
// it. Two signals: notify() — what the column shows changed (a card appeared, went, became active), so it
// re-renders and reads the current state; relayout() — only positions moved (text typed above a card,
// lines re-measured), so it re-places the cards without rendering. Keystrokes mostly send the second.

import type { EditorView } from '@codemirror/view';
import type { EditorExtContext } from '../../../app/contracts.ts';

export class ViewBridge {
  readonly ctx: EditorExtContext;
  view: EditorView | null = null;
  #version = 0;
  readonly #listeners = new Set<() => void>();
  readonly #relayout = new Set<() => void>();

  constructor(ctx: EditorExtContext) {
    this.ctx = ctx;
  }

  readonly subscribe = (cb: () => void): (() => void) => {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  };

  readonly getVersion = (): number => this.#version;

  notify(): void {
    this.#version++;
    for (const l of [...this.#listeners]) l();
  }

  readonly onRelayout = (cb: () => void): (() => void) => {
    this.#relayout.add(cb);
    return () => {
      this.#relayout.delete(cb);
    };
  };

  relayout(): void {
    for (const l of [...this.#relayout]) l();
  }
}
