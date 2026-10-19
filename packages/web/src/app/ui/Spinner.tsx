// Spinner (DESIGN §4.0 "加载中"、§4.11、§4.12): a rotating ring in the current text colour. Standalone it
// announces itself as a status; inside a control (buttons) pass `decorative` and let the control carry
// aria-busy.

import './Spinner.css';
import { cx } from './internal.ts';

export interface SpinnerProps {
  /** Diameter in px: 12 (inline status), 14 (buttons, DESIGN §4.0), 16, 20. */
  size?: 12 | 14 | 16 | 20;
  /** Accessible label of a standalone spinner. */
  label?: string;
  /** Hide from assistive technology (the surrounding control already says it is busy). */
  decorative?: boolean;
  className?: string;
}

export function Spinner({ size = 16, label = '加载中', decorative = false, className }: SpinnerProps) {
  const a11y = decorative ? { 'aria-hidden': true as const } : { role: 'status', 'aria-label': label };
  return <span className={cx('lt-spinner', className)} data-size={size} {...a11y} />;
}
