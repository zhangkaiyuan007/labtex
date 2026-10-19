// IconButton = DESIGN §4.11 ToolbarButton. Sizes xs 24 / sm 28 / md 32 (icon 16 / 18 / 20). Variants:
// icon only (aria-label + tooltip, both from `label`), icon + text, toggle (`pressed` → aria-pressed),
// with menu (a 12px ▾, aria-haspopup="menu"), with a badge in the top-right corner, and round (md, the
// pill-shaped variant of the app rail and channel header). Loading works as in Button: the button stays
// focusable and named (aria-disabled + aria-busy) and ignores clicks, instead of becoming `disabled`.

import { ChevronDown } from 'lucide-react';
import type { ComponentPropsWithRef, MouseEvent, ReactNode } from 'react';
import type { Placement } from './floating.tsx';
import './IconButton.css';
import { cx } from './internal.ts';
import { Spinner } from './Spinner.tsx';
import { Tooltip } from './Tooltip.tsx';

export type IconButtonSize = 'xs' | 'sm' | 'md';

export interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label'> {
  /** Accessible name; also the tooltip text of an icon-only button. Required (DESIGN §4.11). */
  label: string;
  icon: ReactNode;
  size?: IconButtonSize;
  /** Visible text after the icon (the "icon + text" variant); the tooltip is then optional. */
  children?: ReactNode;
  /** Toggle state; undefined = not a toggle. */
  pressed?: boolean;
  /** Draws the ▾ of a button that opens a menu. */
  menu?: boolean;
  /** Content of the corner badge (a count, usually a <Badge>). */
  badge?: ReactNode;
  /** Shortcut keycaps in the tooltip, e.g. 'Mod+Shift+F'. */
  shortcut?: string;
  /** Tooltip side: below for top bars, right for rails (DESIGN §4.11). */
  tooltipPlacement?: Placement;
  /** Show the tooltip even though the button has visible text. */
  tooltip?: boolean;
  round?: boolean;
  loading?: boolean;
}

export function IconButton({
  label,
  icon,
  size = 'sm',
  children,
  pressed,
  menu = false,
  badge,
  shortcut,
  tooltipPlacement = 'bottom',
  tooltip,
  round = false,
  loading = false,
  disabled,
  className,
  type = 'button',
  onClick,
  ...rest
}: IconButtonProps) {
  const withText = children !== undefined && children !== null && children !== false;
  const busy = loading && !disabled;
  const button = (
    <button
      {...rest}
      type={type}
      className={cx('lt-iconbtn', className)}
      data-size={size}
      data-text={withText || undefined}
      data-round={round || undefined}
      aria-label={withText ? undefined : label}
      aria-pressed={pressed}
      aria-haspopup={menu ? 'menu' : rest['aria-haspopup']}
      aria-busy={busy || undefined}
      aria-disabled={busy || rest['aria-disabled'] || undefined}
      disabled={disabled}
      data-loading={busy || undefined}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    >
      <span className="lt-iconbtn-icon" aria-hidden="true">
        {busy ? <Spinner size={size === 'xs' ? 12 : 14} decorative /> : icon}
      </span>
      {withText && <span className="lt-iconbtn-text">{children}</span>}
      {menu && <ChevronDown className="lt-iconbtn-caret" aria-hidden="true" />}
      {badge !== undefined && badge !== null && badge !== false && <span className="lt-iconbtn-badge">{badge}</span>}
    </button>
  );
  const showTooltip = tooltip ?? !withText;
  return showTooltip ? (
    <Tooltip content={label} shortcut={shortcut} placement={tooltipPlacement} describe={withText}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}
