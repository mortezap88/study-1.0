import { useState, type ReactNode } from 'react';

interface LaserCheckProps {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

/**
 * Laser-scan checkbox (prototype #24): 32px box, glowing scan bar sweeps
 * top-to-bottom on check (fill + checkmark revealed by clip-path), and
 * bottom-to-top on uncheck. Replaces the old mechanical SynthKey style.
 * Animation classes are withheld until the first change so pre-checked
 * items mount in their final state without a mount-time sweep.
 */
export function LaserCheck({
  checked,
  onCheckedChange,
  label,
  disabled,
  title,
  ariaLabel,
}: LaserCheckProps) {
  const [animKey, setAnimKey] = useState(0);
  const stateClass =
    animKey === 0
      ? checked
        ? 'is-checked-static'
        : ''
      : checked
        ? 'is-checked'
        : 'is-unchecked';

  return (
    <label
      className={`laser-check ${stateClass}`}
      dir="ltr"
      lang="en"
      title={title}
      data-disabled={disabled || undefined}
    >
      <input
        type="checkbox"
        className="laser-input"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel ?? (typeof label === 'string' ? label : undefined)}
        onChange={(e) => {
          setAnimKey((k) => k + 1);
          onCheckedChange(e.target.checked);
        }}
      />
      <span className="laser-box" aria-hidden="true">
        <span key={animKey} className="laser-fill">
          <svg viewBox="0 0 24 24">
            <path d="M5 12.5 L10 17.5 L19 7.5" />
          </svg>
        </span>
        <span key={`${animKey}-bar`} className="laser-bar" />
      </span>
      {label ? <span className="laser-label">{label}</span> : null}
    </label>
  );
}
