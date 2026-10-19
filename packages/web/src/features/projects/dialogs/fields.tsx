// Form pieces of the projects dialogs: a labelled row, a native select styled like Input (DESIGN §4.0:
// 32 high, radius 8; a native <select> keeps keyboard and screen-reader behaviour for free), and the role
// picker of DESIGN §2.8 / §2.12, whose items are two lines (role name 13/18 500, what it allows 12/16
// --lt-text-3) — a native <option> cannot show that, so it is a button with WP0's Menu.

import { ChevronDown } from 'lucide-react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { Menu } from '../../../app/ui/index.ts';
import './dialogs.css';

export function Field({ label, htmlFor, hint, error, children, readOnly }: {
  label: ReactNode; htmlFor?: string; hint?: ReactNode; error?: ReactNode; children: ReactNode; readOnly?: boolean;
}) {
  return (
    <div className="lt-pfield" data-readonly={readOnly || undefined}>
      <label className="lt-pfield-label" htmlFor={htmlFor}>{label}</label>
      <div className="lt-pfield-control">
        {children}
        {hint && <p className="lt-pfield-hint">{hint}</p>}
        {error && <p className="lt-pfield-error" role="alert">{error}</p>}
      </div>
    </div>
  );
}

export function Select({ className, children, ...rest }: ComponentPropsWithRef<'select'>) {
  return (
    <span className={`lt-pselect${className ? ` ${className}` : ''}`}>
      <select {...rest}>{children}</select>
      <ChevronDown size={16} aria-hidden className="lt-pselect-icon" />
    </span>
  );
}

/** Read-only value shown instead of a control the reader may not change (DESIGN §2.12). */
export function ReadOnlyValue({ children }: { children: ReactNode }) {
  return <span className="lt-pfield-value">{children}</span>;
}

export interface RoleOption<V extends string> { value: V; label: string; desc: string }

/**
 * A select-looking button that opens a menu of roles, each with its description (DESIGN §2.8). The current
 * role is checked. The accessible name is `label` plus the current role ("角色：编辑者").
 */
export function RolePicker<V extends string>({ id, label, value, options, onChange, disabled, className }: {
  id?: string;
  label: string;
  value: V;
  options: ReadonlyArray<RoleOption<V>>;
  onChange: (v: V) => void;
  disabled?: boolean;
  className?: string;
}) {
  const current = options.find(o => o.value === value)?.label ?? value;
  const button = (
    <button
      id={id}
      type="button"
      className={`lt-pselect lt-prole${className ? ` ${className}` : ''}`}
      aria-label={`${label}：${current}`}
      disabled={disabled}
    >
      <span className="lt-prole-value">{current}</span>
      <ChevronDown size={16} aria-hidden className="lt-pselect-icon" />
    </button>
  );
  if (disabled) return button;
  return (
    <Menu
      label={label}
      items={options.map(o => ({
        id: o.value, label: o.label, description: o.desc, checked: o.value === value, onSelect: () => onChange(o.value),
      }))}
    >
      {button}
    </Menu>
  );
}
