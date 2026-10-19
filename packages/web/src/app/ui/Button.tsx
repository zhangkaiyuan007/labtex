// Button (DESIGN §4.0): pill-shaped, weight 600, four variants and three sizes. Loading keeps the label
// and the width: the spinner takes the icon's place, or covers the label when there is no icon.
//
// A loading button is not `disabled`: disabling the focused button would drop focus to <body> (and out
// of a dialog's focus trap) and take its accessible name out of the tree. It stays focusable with
// aria-disabled + aria-busy, ignores clicks (preventDefault also stops a form submit), and keeps its
// label in the accessibility tree even when the spinner covers it.

import type { ComponentPropsWithRef, MouseEvent, ReactNode } from 'react';
import './Button.css';
import { cx } from './internal.ts';
import { Spinner } from './Spinner.tsx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon, e.g. a lucide-react element; sized by the button (16, or 20 for lg). */
  icon?: ReactNode;
  loading?: boolean;
  /** Stretch to the container width (login, mobile sheets). */
  block?: boolean;
  children?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  loading = false,
  block = false,
  disabled,
  className,
  type = 'button',
  children,
  onClick,
  ...rest
}: ButtonProps) {
  const hasIcon = icon !== undefined && icon !== null;
  const busy = loading && !disabled;
  return (
    <button
      {...rest}
      type={type}
      className={cx('lt-btn', className)}
      data-variant={variant}
      data-size={size}
      data-block={block || undefined}
      data-loading={busy || undefined}
      disabled={disabled}
      aria-disabled={busy || rest['aria-disabled'] || undefined}
      aria-busy={busy || undefined}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    >
      {hasIcon && (
        <span className="lt-btn-icon" aria-hidden="true">
          {busy ? <Spinner size={14} decorative /> : icon}
        </span>
      )}
      {children !== undefined && (
        <span className="lt-btn-label" data-covered={(busy && !hasIcon) || undefined}>
          {children}
        </span>
      )}
      {busy && !hasIcon && (
        <span className="lt-btn-cover" aria-hidden="true">
          <Spinner size={14} decorative />
        </span>
      )}
    </button>
  );
}
