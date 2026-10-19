// Input (DESIGN §4.0): 32 high (40 on the login and invite pages), radius 8, 14/20 (16/24 on phones so
// iOS does not zoom), surface background, strong border; accent border and a 3px halo on focus; danger
// border when invalid. Optional leading / trailing slots (e.g. the password show/hide button, §2.1).

import type { ComponentPropsWithRef, ReactNode } from 'react';
import './Input.css';
import { cx } from './internal.ts';

export interface InputProps extends Omit<ComponentPropsWithRef<'input'>, 'size'> {
  size?: 'md' | 'lg';
  invalid?: boolean;
  /** Content inside the box before / after the text (icons, buttons). */
  leading?: ReactNode;
  trailing?: ReactNode;
}

export function Input({ size = 'md', invalid = false, leading, trailing, className, ...rest }: InputProps) {
  const input = <input {...rest} className="lt-input-field" aria-invalid={invalid || rest['aria-invalid'] || undefined} />;
  return (
    <span
      className={cx('lt-input', className)}
      data-size={size}
      data-invalid={invalid || undefined}
      data-disabled={rest.disabled || undefined}
    >
      {leading !== undefined && <span className="lt-input-slot">{leading}</span>}
      {input}
      {trailing !== undefined && <span className="lt-input-slot">{trailing}</span>}
    </span>
  );
}
