import type { HTMLAttributes, ReactNode } from "react";
import styles from "./styles";

export type NoticeTone = "info" | "success" | "warn" | "error";

const toneClass: Record<NoticeTone, string> = {
  info: styles.noticeInfo ?? "",
  success: styles.noticeSuccess ?? "",
  warn: styles.noticeWarn ?? "",
  error: styles.noticeError ?? "",
};

export type NoticeProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  tone: NoticeTone;
  title?: ReactNode;
  /** A button or link on the right, such as a secondary Button. */
  action?: ReactNode;
};

/**
 * A banner across the page. It has no live role by default, because most notices are part of the
 * page when it loads. Pass role="status" or role="alert" when one appears after an action.
 */
export function Notice({ tone, title, action, children, className, ...rest }: NoticeProps) {
  return (
    <div {...rest} className={[styles.notice, toneClass[tone], className].filter(Boolean).join(" ")} data-tone={tone}>
      <div className={styles.noticeText}>
        {title === undefined ? null : <p className={styles.noticeTitle}>{title}</p>}
        {children === undefined ? null : <div className={styles.noticeBody}>{children}</div>}
      </div>
      {action === undefined ? null : <div className={styles.noticeAction}>{action}</div>}
    </div>
  );
}
