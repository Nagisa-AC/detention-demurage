import type { HTMLAttributes, ReactNode } from "react";
import styles from "./styles";

export type SettingsRowProps = {
  /** The setting's name, drawn in the serif on the left. */
  label: string;
  /** What is set now. */
  children: ReactNode;
  /** A button, link or control on the right. */
  action?: ReactNode;
};

/** A card of setting rows, drawn as P15 Account: name, current value, and an action on the right. */
export function SettingsList({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return <section {...rest} className={[styles.settingsList, className].filter(Boolean).join(" ")} />;
}

/** One row of a SettingsList. On a narrow screen the value and action drop below the name. */
export function SettingsRow({ label, children, action }: SettingsRowProps) {
  return (
    <div className={styles.settingsRow}>
      <h2 className={styles.settingsLabel}>{label}</h2>
      <div className={styles.settingsValue}>{children}</div>
      {action === undefined ? null : <div className={styles.settingsAction}>{action}</div>}
    </div>
  );
}
