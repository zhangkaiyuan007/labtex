// Switch (DESIGN §4.0): 36 × 20 track, 16px thumb; accent track when on. A button with role="switch".

import type { ComponentPropsWithRef } from 'react';
import './Switch.css';
import { cx } from './internal.ts';

export interface SwitchProps extends Omit<ComponentPropsWithRef<'button'>, 'onChange' | 'children' | 'role'> {
  checked: boolean;
  onChange?: (checked: boolean) => void;
}

export function Switch({ checked, onChange, className, disabled, onClick, type = 'button', ...rest }: SwitchProps) {
  return (
    <button
      {...rest}
      type={type}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className={cx('lt-switch', className)}
      onClick={e => {
        onClick?.(e);
        if (!e.defaultPrevented) onChange?.(!checked);
      }}
    >
      <span className="lt-switch-thumb" aria-hidden="true" />
    </button>
  );
}
