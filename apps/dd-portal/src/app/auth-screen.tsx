import type { ReactNode } from "react";
import { SplitScreen } from "ui";

const ABOUT = "Demurrage and detention invoices audited against your contract, the carrier's schedule and FMC billing rules.";

/** Free days, then two charged inside free time, then charged days: the strip drawn on portal-signin. */
const DAYS = ["free", "free", "free", "inside", "inside", "", "", "", "", "", ""] as const;

/** Decorative and static, as drawn on portal-signin. No customer data is behind it. */
function ContainerStrip() {
  return (
    <div className="strip" aria-hidden="true">
      <div className="strip-head">
        <code>SLLU0000048</code>
        <span>Charged during free time</span>
      </div>
      <div className="strip-days">
        {DAYS.map((kind, index) => (
          <i key={index} className={kind} />
        ))}
      </div>
    </div>
  );
}

/** The navy side of every sign-in page, as drawn on portal-signin. The sign-in and code pages show the container strip. */
export function AuthScreen({
  headline,
  strip = false,
  children,
}: {
  headline?: ReactNode;
  strip?: boolean;
  children: ReactNode;
}) {
  return (
    <SplitScreen
      headline={headline ?? "Demurrage and detention, checked line by line."}
      aside={
        strip ? (
          <>
            {ABOUT}
            <ContainerStrip />
          </>
        ) : (
          ABOUT
        )
      }
      foot="© Tidemark Recovery"
    >
      {children}
    </SplitScreen>
  );
}
