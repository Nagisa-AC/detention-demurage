import type { ReactNode } from "react";
import type { Session } from "./session";
import { StaffFrame, type StaffTab } from "./staff-frame";
import type { ThemeName } from "./theme";

export type ShellTab = StaffTab;

/**
 * The staff header and frame around a page that is not reskinned yet. The page keeps its own
 * spacing and styles. The caller has already called requireSession.
 */
export function Shell({
  session,
  active,
  theme,
  waiting,
  children,
}: {
  session: Session;
  active: ShellTab;
  theme: ThemeName;
  waiting: number | null;
  children?: ReactNode;
}) {
  return (
    <StaffFrame session={session} active={active} theme={theme} waiting={waiting} padded={false}>
      {children}
    </StaffFrame>
  );
}
