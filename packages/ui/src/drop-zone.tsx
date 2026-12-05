"use client";

import { useId, useState, type DragEvent, type ReactNode } from "react";
import styles from "./styles";

export type DropZoneProps = {
  title: ReactNode;
  /** One line under the title, such as the accepted files and the size limit. */
  hint?: ReactNode;
  /** The text of the file picker. It is a real file input, so it takes keyboard focus. */
  chooseLabel: string;
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
};

/**
 * The dashed drop area on P12. Dropping files or choosing them calls onFiles. A client component.
 */
export function DropZone({ title, hint, chooseLabel, accept, multiple = true, disabled = false, onFiles }: DropZoneProps) {
  const inputId = useId();
  const [over, setOver] = useState(false);
  const take = (list: FileList | null) => {
    if (disabled || list === null || list.length === 0) return;
    onFiles(Array.from(list));
  };
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!disabled) setOver(true);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setOver(false);
    take(event.dataTransfer.files);
  };
  const classes = [styles.dropZone, over ? styles.dropZoneOver : null, disabled ? styles.dropZoneDisabled : null]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes} onDragOver={onDragOver} onDragLeave={() => setOver(false)} onDrop={onDrop} data-over={over ? "true" : undefined}>
      <p className={styles.dropZoneTitle}>{title}</p>
      <p className={styles.dropZoneHint}>
        {hint === undefined ? null : <span>{hint} · </span>}
        <input
          id={inputId}
          className={styles.dropZoneInput}
          type="file"
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          onChange={(event) => {
            take(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        <label htmlFor={inputId} className={styles.dropZoneChoose}>
          {chooseLabel}
        </label>
      </p>
    </div>
  );
}
