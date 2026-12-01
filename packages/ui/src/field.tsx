import { useId, type ChangeEvent } from "react";
import styles from "./styles";

type Common = {
  label: string;
  name: string;
  hint?: string;
  error?: string;
};

type TextField = Common & {
  kind: "text";
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  onChange?: (value: string) => void;
};

type SelectField = Common & {
  kind: "select";
  value?: string;
  defaultValue?: string;
  options: readonly { value: string; label: string }[];
  onChange?: (value: string) => void;
};

type CheckField = Common & {
  kind: "checkbox";
  checked?: boolean;
  defaultChecked?: boolean;
  onChange?: (checked: boolean) => void;
};

export type FieldProps = TextField | SelectField | CheckField;

export function Field(props: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const described = [props.hint === undefined ? null : hintId, props.error === undefined ? null : errorId]
    .filter((item) => item !== null)
    .join(" ");
  const describedBy = described === "" ? undefined : described;
  return (
    <div className={styles.field}>
      {props.kind === "checkbox" ? (
        <label className={styles.check} htmlFor={id}>
          <CheckControl id={id} describedBy={describedBy} field={props} />
          <span className={styles.box} aria-hidden="true" />
          {props.label}
        </label>
      ) : (
        <>
          <label className={styles.label} htmlFor={id}>
            {props.label}
          </label>
          {props.kind === "text" ? <TextControl id={id} describedBy={describedBy} field={props} /> : null}
          {props.kind === "select" ? <SelectControl id={id} describedBy={describedBy} field={props} /> : null}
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

function aria(describedBy: string | undefined, error: string | undefined): {
  "aria-invalid"?: true;
  "aria-describedby"?: string;
} {
  return {
    ...(describedBy === undefined ? {} : { "aria-describedby": describedBy }),
    ...(error === undefined ? {} : { "aria-invalid": true as const }),
  };
}

function TextControl({ id, describedBy, field }: { id: string; describedBy: string | undefined; field: TextField }) {
  const shared = {
    id,
    name: field.name,
    className: styles.input,
    onChange:
      field.onChange === undefined
        ? undefined
        : (event: ChangeEvent<HTMLInputElement>) => field.onChange?.(event.target.value),
    ...aria(describedBy, field.error),
    ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
  };
  if (field.value !== undefined) return <input {...shared} value={field.value} />;
  return <input {...shared} defaultValue={field.defaultValue ?? ""} />;
}

function SelectControl({
  id,
  describedBy,
  field,
}: {
  id: string;
  describedBy: string | undefined;
  field: SelectField;
}) {
  const shared = {
    id,
    name: field.name,
    className: styles.select,
    onChange:
      field.onChange === undefined
        ? undefined
        : (event: ChangeEvent<HTMLSelectElement>) => field.onChange?.(event.target.value),
    ...aria(describedBy, field.error),
  };
  const options = field.options.map((option) => (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  ));
  if (field.value !== undefined) {
    return (
      <select {...shared} value={field.value}>
        {options}
      </select>
    );
  }
  return (
    <select {...shared} defaultValue={field.defaultValue ?? field.options[0]?.value ?? ""}>
      {options}
    </select>
  );
}

function CheckControl({
  id,
  describedBy,
  field,
}: {
  id: string;
  describedBy: string | undefined;
  field: CheckField;
}) {
  const shared = {
    id,
    name: field.name,
    type: "checkbox" as const,
    onChange:
      field.onChange === undefined
        ? undefined
        : (event: ChangeEvent<HTMLInputElement>) => field.onChange?.(event.target.checked),
    ...aria(describedBy, field.error),
  };
  if (field.checked !== undefined) return <input {...shared} checked={field.checked} />;
  return <input {...shared} defaultChecked={field.defaultChecked ?? false} />;
}
