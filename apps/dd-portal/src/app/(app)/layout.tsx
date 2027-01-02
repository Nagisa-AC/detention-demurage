import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { withPortalQuery } from "portal";
import { LIST_COOKIE, OFFER_PASSKEY_COOKIE } from "../../auth/cookies";
import { requireAccount } from "../../auth/session";
import { listSessionOf } from "../../list-session";
import { Shell } from "../../shell";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const account = await requireAccount();
  const jar = await cookies();
  if (jar.get(OFFER_PASSKEY_COOKIE)?.value === "1") redirect("/passkey");
  const listSession = listSessionOf(jar.get(LIST_COOKIE)?.value ?? null, account);
  let company = "Your account";
  try {
    const profile = await withPortalQuery(account.customer, (views) => views.profile());
    if (profile !== null && profile.display_name !== "") company = profile.display_name;
  } catch {
    company = "Your account";
  }
  return (
    <div className="signed-in">
      <Shell company={company} listSession={listSession}>
        {children}
      </Shell>
    </div>
  );
}
