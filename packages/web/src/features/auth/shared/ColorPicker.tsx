// "你的颜色" (DESIGN §2.1 选颜色, §2.9 我的颜色): eight 24px swatches, 8 apart; the chosen one has a 2px
// --lt-text-1 ring with a 2px gap. Below, a preview in the current theme: a 2px caret, a name tag and a
// chat name, the three places the colour shows up (DESIGN §3.4). A radiogroup: ←→↑↓ move the choice.

import { COLOR_COUNT, type ColorIndex } from '@labtex/shared';
import { useRef, type KeyboardEvent } from 'react';
import './ColorPicker.css';

/** DESIGN §3.4 colour names, for screen readers. */
export const COLOR_NAMES: readonly string[] = ['红', '橙', '琥珀', '绿', '青绿', '蓝', '紫', '粉'];

export interface ColorPickerProps {
  /** null = nothing chosen yet (the server assigns the least used colour on registration). */
  value: ColorIndex | null;
  onChange: (value: ColorIndex) => void;
  /** Name shown in the preview. */
  name: string;
  label?: string;
  disabled?: boolean;
}

export function ColorPicker({ value, onChange, name, label = '你的颜色', disabled = false }: ColorPickerProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const focusIndex = value ?? 0;
  const move = (e: KeyboardEvent, i: number) => {
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (delta === 0) return;
    e.preventDefault();
    const next = ((i + delta + COLOR_COUNT) % COLOR_COUNT) as ColorIndex;
    refs.current[next]?.focus();
    onChange(next);
  };
  const shownName = name.trim() || '张三';
  return (
    <div className="lt-colorpicker">
      <div role="radiogroup" aria-label={label} className="lt-colorpicker-swatches">
        {Array.from({ length: COLOR_COUNT }, (_, i) => (
          <button
            key={i}
            ref={el => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={value === i}
            aria-label={COLOR_NAMES[i]}
            tabIndex={i === focusIndex ? 0 : -1}
            disabled={disabled}
            data-ucolor={i}
            className="lt-colorpicker-swatch"
            onClick={() => onChange(i as ColorIndex)}
            onKeyDown={e => move(e, i)}
          />
        ))}
      </div>
      <div className="lt-colorpicker-preview" data-ucolor={value ?? undefined} data-unset={value === null || undefined} aria-hidden="true">
        <span className="lt-colorpicker-preview-label">预览：</span>
        <span className="lt-colorpicker-caret" />
        <span className="lt-colorpicker-tag">{shownName}</span>
        <span className="lt-colorpicker-chat"><span className="lt-colorpicker-chat-name">{shownName}</span>：大家好</span>
      </div>
    </div>
  );
}
