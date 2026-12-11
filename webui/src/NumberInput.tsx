import { useEffect, useState, type InputHTMLAttributes } from 'react';

export function NumberInput({
  value,
  min,
  max,
  onValueChange,
  onFocus,
  onBlur,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'min' | 'max'> & {
  value: number;
  min?: number;
  max?: number;
  onValueChange(next: number): void;
}) {
  const [text, setText] = useState(() => String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);

  return (
    <input
      {...props}
      type="text"
      inputMode="numeric"
      value={text}
      onFocus={event => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={event => {
        setFocused(false);
        const trimmed = text.trim();
        if (trimmed === '' || trimmed === '-' || !Number.isFinite(Number(trimmed))) {
          setText(String(value));
        } else {
          let parsed = Math.round(Number(trimmed));
          if (min !== undefined) parsed = Math.max(min, parsed);
          if (max !== undefined) parsed = Math.min(max, parsed);
          onValueChange(parsed);
          setText(String(parsed));
        }
        onBlur?.(event);
      }}
      onChange={event => {
        const raw = event.target.value;
        const allowNegative = min === undefined || min < 0;
        if (allowNegative ? !/^-?\d*$/.test(raw) : !/^\d*$/.test(raw)) return;
        setText(raw);
        if (raw !== '' && raw !== '-') {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) onValueChange(parsed);
        }
      }}
    />
  );
}
