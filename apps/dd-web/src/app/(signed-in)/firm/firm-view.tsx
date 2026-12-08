import { PageTitle, Panel } from "ui";
import type { FirmProfile } from "../../../firm";
import { formatSavedAt } from "../../../settings";
import { FirmForm } from "./firm-form";
import styles from "./firm.module.css";

/** The firm profile printed on every report, in the INTERNAL theme. There is no drawn screen for it, so it follows I04's form layout. */
export function FirmView({ firm }: { firm: FirmProfile | null }) {
  return (
    <>
      <PageTitle
        eyebrow="Firm"
        title="Firm profile"
        meta={firm === null ? "No profile yet" : `Version ${firm.version} · ${formatSavedAt(firm.createdAt)}`}
      />
      <div className={styles.grid}>
        <Panel title="Printed on every report">
          <FirmForm
            firmName={firm?.firmName ?? ""}
            cityState={firm?.cityState ?? ""}
            replyTo={firm?.replyTo ?? ""}
            signerName={firm?.signerName ?? ""}
            signerTitle={firm?.signerTitle ?? ""}
          />
        </Panel>
        <Panel title="How versions work">
          <p className={styles.note}>Each save is a new version. Reports keep the version they were built with.</p>
          <p className={styles.note}>{firm === null ? "Reports cannot be built until a profile is saved." : "The next report uses this version."}</p>
        </Panel>
      </div>
    </>
  );
}
