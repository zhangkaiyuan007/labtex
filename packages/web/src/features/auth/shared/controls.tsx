// Small form pieces of the auth, settings and admin pages, all from --lt-* tokens:
//   Select        a native <select> styled like Input (DESIGN §2.9 "下拉 32 高")
//   SettingRow    the two-column settings row (DESIGN §2.9: label 14/20 500 + help 12/16, control on the right)
//   FieldError    a field's error line (12/16 --lt-danger, DESIGN §2.1)
//   PasswordInput an Input with the 32px show / hide button (DESIGN §2.1)
//   SignalBars    the 16px signal bars of DESIGN §4.17 for a given quality (the admin network table)

import type { NetQuality } from '@labtex/shared';
import { ChevronDown, Eye, EyeOff } from 'lucide-react';
import { useId, useState, type ComponentPropsWithRef, type ReactNode } from 'react';
import { IconButton, Input, Menu, type InputProps } from '../../../app/ui/index.ts';
import './controls.css';

// ---------------------------------------------------------------------------------------------------------------

export interface MenuSelectOption<V extends string> { value: V; label: string; description?: string }

/**
 * A select-looking trigger that opens a Menu: for choices with a second line (the role pickers of DESIGN
 * §2.8: role name 13/18 500 + what it allows 12/16 --lt-text-3).
 */
export function MenuSelect<V extends string>({ value, options, onChange, label, disabled = false, width }: {
  value: V; options: readonly MenuSelectOption<V>[]; onChange: (value: V) => void; label: string; disabled?: boolean; width?: number;
}) {
  const current = options.find(o => o.value === value);
  return (
    <Menu
      label={label}
      width={width}
      items={options.map(o => ({
        id: o.value, label: o.label, description: o.description, checked: o.value === value, onSelect: () => onChange(o.value),
      }))}
    >
      <button type="button" className="lt-menuselect" disabled={disabled} aria-label={`${label}：${current?.label ?? ''}`}>
        <span className="lt-menuselect-label">{current?.label ?? '—'}</span>
        <ChevronDown className="lt-menuselect-chevron" aria-hidden="true" />
      </button>
    </Menu>
  );
}

// ---------------------------------------------------------------------------------------------------------------

export interface SelectOption<V extends string> { value: V; label: string; disabled?: boolean }

export interface SelectProps<V extends string> extends Omit<ComponentPropsWithRef<'select'>, 'value' | 'onChange' | 'children'> {
  value: V;
  options: readonly SelectOption<V>[];
  onChange: (value: V) => void;
  invalid?: boolean;
}

export function Select<V extends string>({ value, options, onChange, invalid = false, className, ...rest }: SelectProps<V>) {
  return (
    <span className={['lt-select', className].filter(Boolean).join(' ')} data-invalid={invalid || undefined} data-disabled={rest.disabled || undefined}>
      <select {...rest} value={value} aria-invalid={invalid || undefined} onChange={e => onChange(e.target.value as V)}>
        {options.map(o => (
          <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
        ))}
      </select>
      <ChevronDown className="lt-select-chevron" aria-hidden="true" />
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------

export interface SettingRowProps {
  label: ReactNode;
  help?: ReactNode;
  /** Error under the control (e.g. "范围 0.5–86 400 秒"). */
  error?: string | null;
  /** Renders the control; receives the ids to wire label and description to it. */
  children: (ids: { controlId: string; describedBy: string | undefined }) => ReactNode;
  className?: string;
  id?: string;
}

export function SettingRow({ label, help, error, children, className, id }: SettingRowProps) {
  const base = useId();
  const controlId = `${base}-control`;
  const helpId = help ? `${base}-help` : undefined;
  const errorId = error ? `${base}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={['lt-setting-row', className].filter(Boolean).join(' ')} id={id}>
      <div className="lt-setting-text">
        <label className="lt-setting-label" htmlFor={controlId}>{label}</label>
        {help && <p className="lt-setting-help" id={helpId}>{help}</p>}
      </div>
      <div className="lt-setting-control">
        {children({ controlId, describedBy })}
        {error && <FieldError id={errorId}>{error}</FieldError>}
      </div>
    </div>
  );
}

export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return <p className="lt-field-error" id={id} role="alert">{children}</p>;
}

// ---------------------------------------------------------------------------------------------------------------

export function PasswordInput(props: Omit<InputProps, 'type' | 'trailing'>) {
  const [shown, setShown] = useState(false);
  return (
    <Input
      {...props}
      type={shown ? 'text' : 'password'}
      trailing={
        <IconButton
          label={shown ? '隐藏密码' : '显示密码'}
          icon={shown ? <EyeOff /> : <Eye />}
          size="md"
          tooltip={false}
          pressed={shown}
          onClick={() => setShown(s => !s)}
        />
      }
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------

const LIT_BARS: Record<NetQuality, number> = { good: 3, fair: 2, poor: 1, offline: 0 };

export function SignalBars({ quality, label }: { quality: NetQuality; label?: string }) {
  const lit = LIT_BARS[quality];
  return (
    <span className="lt-signal" data-quality={quality} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {[1, 2, 3].map(n => (
        <span key={n} className="lt-signal-bar" data-bar={n} data-lit={n <= lit ? '' : undefined} />
      ))}
    </span>
  );
}
