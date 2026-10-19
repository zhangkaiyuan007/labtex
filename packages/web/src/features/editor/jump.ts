// The "flash" of EditorBus.openFile(…, { flash: true }) (log entries, outline, anchors), DESIGN §2.3 / §4.7:
// - a text range (an anchor) gets the jump highlight: --lt-jump-hl behind the text, held for 60 % of
//   --lt-dur-highlight and faded over the rest by CSS, plus a 1px --lt-jump-outline frame that stays until
//   the user's next click in the editor;
// - a line target (log entry, outline, SyncTeX) gets the same background on its line, gone after the flash.
// With reduced motion the CSS animation is off: the highlight shows for the full time and is then removed.

import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';

/** DESIGN §3.10 --lt-dur-highlight. */
export const FLASH_MS = 2000;

const setFlash = StateEffect.define<{ from: number; to: number } | null>();
/** The outline of a range flash outlives the background: removed on the next click. */
const clearOutline = StateEffect.define<null>();

const flashLine = Decoration.line({ class: 'lt-jump-flash' });
const flashMark = Decoration.mark({ class: 'lt-jump-flash lt-jump-outline' });
const outlineMark = Decoration.mark({ class: 'lt-jump-outline' });

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(clearOutline)) deco = Decoration.none;
      if (!e.is(setFlash)) continue;
      if (!e.value) {
        // End of the flash: a range keeps its frame, a line flash disappears.
        const keep: Range<Decoration>[] = [];
        deco.between(0, tr.state.doc.length, (from, to, value) => {
          if (value.spec.class === flashMark.spec.class && to > from) keep.push(outlineMark.range(from, to));
        });
        deco = Decoration.set(keep);
        continue;
      }
      const { from, to } = e.value;
      if (to > from) {
        deco = Decoration.set([flashMark.range(from, to)]);
        continue;
      }
      const line = tr.state.doc.lineAt(from);
      deco = Decoration.set([flashLine.range(line.from)]);
    }
    return deco;
  },
  provide: f => EditorView.decorations.from(f),
});

export function jumpFlash(): Extension {
  return [
    flashField,
    EditorView.domEventHandlers({
      pointerdown(_event, view) {
        if (view.state.field(flashField).size > 0) view.dispatch({ effects: clearOutline.of(null) });
        return false;
      },
    }),
  ];
}

/** Flashes [from, to] (a range) or the line of `from` (when the range is empty) for FLASH_MS. */
export function flashRange(view: EditorView, from: number, to: number) {
  view.dispatch({ effects: setFlash.of({ from, to }) });
  setTimeout(() => {
    // The view may have moved on to another file (its state no longer has the field) or been destroyed.
    if (view.state.field(flashField, false)) view.dispatch({ effects: setFlash.of(null) });
  }, FLASH_MS);
}

/** Decorations currently drawn by the flash (tests). */
export function flashDecorations(view: EditorView): { from: number; to: number; className: string }[] {
  const out: { from: number; to: number; className: string }[] = [];
  view.state.field(flashField, false)?.between(0, view.state.doc.length, (from, to, value) => {
    out.push({ from, to, className: String(value.spec.class) });
  });
  return out;
}
