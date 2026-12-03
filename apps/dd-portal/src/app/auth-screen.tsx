import type { ReactNode } from "react";
import { SplitScreen } from "ui";

/** The navy side of every sign-in page, as drawn on portal-signin. */
export function AuthScreen({ headline, children }: { headline?: ReactNode; children: ReactNode }) {
  return (
    <SplitScreen
      headline={headline ?? "Demurrage and detention, checked line by line."}
      aside="Demurrage and detention invoices audited against your contract, the carrier's schedule and FMC billing rules."
      foot="© Tidemark Recovery"
    >
      {children}
    </SplitScreen>
  );
}
