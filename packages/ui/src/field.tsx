import { useId, type InputHTMLAttributes, type SelectHTMLAttributes } from "react";
import styles from "./styles";

type Common = {
  label: string;
  name: string;
  hint?: string;
  error?: string;
};

/** The kit sets these itself. */
type Owned = keyof Common | "type" | "children";

/** The text-like input types a text field may use. */
export const textTypes = ["text", "email", "password", "number", "tel", "search", "url", "date"] as const;
export type TextType = (typeof textTypes)[number];

type TextField = Common &
  Omit<InputHTMLAttributes<HTMLInputElement>, Owned> & {
    kind: "text";
    /** Defaults to "text". */
    type?: TextType;
  };

type SelectField = Common &
  Omit<SelectHTMLAttributes<HTMLSelectElement>, Owned | "multiple"> & {
    kind: "select";
    options: readonly { value: string; label: string }[];
  };

type CheckField = Common &
  Omit<InputHTMLAttributes<HTMLInputElement>, Owned> & {
    kind: "checkbox";
  };

export type FieldProps = TextField | SelectField | CheckField;

/**
 * A labelled text input, select, or checkbox. A text field takes a text-like `type`
 * (text, email, password, number, tel, search, url, date), defaulting to text. Native props (required, disabled, autoComplete,
 * inputMode, aria-*, event handlers, and the rest) pass through to the control.
 */
export function Field(props: FieldProps) {
  const generatedId = useId();
  const id = props.id ?? generatedId;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy =
    [props["aria-describedby"], props.hint === undefined ? undefined : hintId, props.error === undefined ? undefined : errorId]
      .filter((item) => item !== undefined && item !== "")
      .join(" ") || undefined;
  const control = {
    id,
    "aria-describedby": describedBy,
    "aria-invalid": props.error === undefined ? props["aria-invalid"] : true,
  };
  return (
    <div className={styles.field}>
      {props.kind === "checkbox" ? (
        <label className={styles.check} htmlFor={id}>
          <CheckControl field={props} control={control} />
          <span className={styles.box} aria-hidden="true" />
          {props.label}
        </label>
      ) : (
        <>
          <label className={styles.label} htmlFor={id}>
            {props.label}
          </label>
          {props.kind === "text" ? <TextControl field={props} control={control} /> : null}
          {props.kind === "select" ? <SelectControl field={props} control={control} /> : null}
        </>
      )}
      {props.hint === undefined ? null : (
        <p className={styles.hint} id={hintId}>
          {props.hint}
        </p>
      )}
      {props.error === undefined ? null : (
        <p className={styles.error} id={errorId}>
          {props.error}
        </p>
      )}
    </div>
  );
}

type Control = {
  id: string;
  "aria-describedby": string | undefined;
  "aria-invalid": InputHTMLAttributes<HTMLInputElement>["aria-invalid"];
};

const kitKeys = ["kind", "label", "hint", "error"] as const;

/** The field's props without the kit's own keys, for spreading onto the native control. */
function nativeOf<T extends object>(field: T): Omit<T, (typeof kitKeys)[number]> {
  const native: Record<string, unknown> = { ...(field as Record<string, unknown>) };
  for (const key of kitKeys) delete native[key];
  return native as Omit<T, (typeof kitKeys)[number]>;
}

function merge(kit: string | undefined, extra: string | undefined): string {
  return [kit, extra].filter(Boolean).join(" ");
}

function TextControl({ field, control }: { field: TextField; control: Control }) {
  const { className, type, ...native } = nativeOf(field);
  const uncontrolled = native.value === undefined && native.defaultValue === undefined ? { defaultValue: "" } : {};
  // A caller without types could pass "checkbox" or "file". Anything outside the list stays "text".
  const inputType = type !== undefined && (textTypes as readonly string[]).includes(type) ? type : "text";
  return <input {...uncontrolled} {...native} {...control} type={inputType} className={merge(styles.input, className)} />;
}

function SelectControl({ field, control }: { field: SelectField; control: Control }) {
  const { options, className, ...native } = nativeOf(field);
  const uncontrolled =
    native.value === undefined && native.defaultValue === undefined ? { defaultValue: options[0]?.value ?? "" } : {};
  return (
    <select {...uncontrolled} {...native} {...control} className={merge(styles.select, className)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

function CheckControl({ field, control }: { field: CheckField; control: Control }) {
  const native = nativeOf(field);
  const uncontrolled = native.checked === undefined && native.defaultChecked === undefined ? { defaultChecked: false } : {};
  return <input {...uncontrolled} {...native} {...control} type="checkbox" />;
}
