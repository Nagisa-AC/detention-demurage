import type { ReactNode } from "react";
import styles from "./styles";

export type StepState = "done" | "current" | "todo";

export type Step = {
  label: string;
  state: StepState;
  /** A short line under the bar. */
  sub?: ReactNode;
};

const stateText: Record<StepState, string> = {
  done: "done",
  current: "current step",
  todo: "not started",
};

/**
 * Numbered progress steps with a bar under each, drawn as on P02. A finished step shows a check,
 * the current one is navy, later ones are quiet. The steps stack on a narrow screen.
 * `layout="list"` draws them one per line, as the case steps on I09.
 */
export function Steps({
  label,
  steps,
  layout = "row",
}: {
  label: string;
  steps: readonly Step[];
  /** "row" is P02's bar of steps. "list" stacks them in a side panel with no bars, drawn as the case steps on I09. */
  layout?: "row" | "list";
}) {
  return (
    <ol className={layout === "list" ? `${styles.steps} ${styles.stepsList}` : styles.steps} aria-label={label}>
      {steps.map((step, index) => (
        <li
          key={step.label}
          className={[styles.step, step.state === "done" ? styles.stepDone : "", step.state === "current" ? styles.stepCurrent : ""]
            .filter(Boolean)
            .join(" ")}
          aria-current={step.state === "current" ? "step" : undefined}
        >
          <div className={styles.stepHead}>
            <span className={styles.stepMark} aria-hidden="true">
              {step.state === "done" ? "✓" : index + 1}
            </span>
            <span className={styles.stepLabel}>{step.label}</span>
            <span className={styles.srOnly}>, {stateText[step.state]}</span>
          </div>
          <div className={styles.stepBar} aria-hidden="true" />
          {step.sub === undefined ? null : <div className={styles.stepSub}>{step.sub}</div>}
        </li>
      ))}
    </ol>
  );
}
