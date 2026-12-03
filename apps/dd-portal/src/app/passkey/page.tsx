import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { withPortalQuery } from "portal";
import { EMAIL_COOKIE, OFFER_PASSKEY_COOKIE } from "../../auth/cookies";
import { requireAccount } from "../../auth/session";
import { PasskeyReady, PasskeySetup } from "./views";

export default async function PasskeyPage({
  searchParams,
}: {
  searchParams: Promise<{ ready?: string }>;
}) {
  const account = await requireAccount();
  const ready = (await searchParams).ready === "1";
  if (!ready && (await cookies()).get(OFFER_PASSKEY_COOKIE)?.value !== "1") redirect("/");
  const email = account.email ?? (await cookies()).get(EMAIL_COOKIE)?.value ?? "your email";
  let company = "";
  try {
    const profile = await withPortalQuery(account.customer, (views) => views.profile());
    if (profile !== null && profile.display_name !== "") company = profile.display_name;
  } catch {
    company = "";
  }
  const headline = company === "" ? "Welcome to Tidemark." : `Welcome to Tidemark, ${company}.`;
  return ready ? <PasskeyReady headline={headline} /> : <PasskeySetup headline={headline} email={email} />;
}
