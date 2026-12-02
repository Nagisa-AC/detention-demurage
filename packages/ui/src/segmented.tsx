import { useId, type ChangeEvent } from "react";
import styles from "./styles";

export type SegmentedProps = {
  /** Names the group for screen readers. */
  label: string;
  /** The form field name. */
  name: string;
  options: readonly { value: string; label: string }[];
  /** Uncontrolled start. Defaults to the first option. */
  defaultValue?: string;
  /** Controlled value. Pass with onChange. */
  value?: string;
  onChange?: (event: ChangeEvent<HTMLInputElement>) => void;
  disabled?: boolean;
};

/**
 * A segmented control built on native radio buttons, so it submits with a form and the keyboard
 * works as it does for any radio group: Tab reaches the selected segment and the arrow keys move
 * and select.
 */
export function Segmented({ label, name, options, defaultValue, value, onChange, disabled }: SegmentedProps) {
  const base = useId();
  const start = defaultValue ?? options[0]?.value;
  return (
    <div className={styles.segmented} role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const id = `${base}-${option.value}`;
        const state =
          value === undefined
            ? { defaultChecked: option.value === start }
            : { checked: option.value === value, onChange: onChange ?? (() => undefined) };
        return (
          <label key={option.value} className={styles.segment} htmlFor={id}>
            <input
              {...state}
              {...(value === undefined && onChange !== undefined ? { onChange } : {})}
              className={styles.segmentInput}
              type="radio"
              id={id}
              name={name}
              value={option.value}
              disabled={disabled}
            />
            <span className={styles.segmentFace}>{option.label}</span>
          </label>
        );
      })}
    </div>
  );
}
