import { withPortalQuery, type PortalAccount } from "portal";

export type AccountModel = {
  /** From the verified sign-in token. Null when the token carried none. */
  email: string | null;
  /** The customer's display name from portal_profile. Null when none is set. */
  company: string | null;
};

/** The settings on P15 that need data or features Tidemark does not have yet. Each shows "Coming soon". */
export const COMING_SOON = [
  { label: "People", text: "Invite your team and choose who approves disputes." },
  { label: "Companies", text: "Add another company to this account." },
  { label: "Letter of authorization", text: "Sign and view your letter of authorization." },
  { label: "Email forwarding", text: "Forward invoices to Tidemark from your inbox." },
  { label: "Accounting", text: "Connect your accounting system." },
  { label: "Plan and billing", text: "See your plan and what we bill you." },
  { label: "Security", text: "Manage passkeys and see recent sign-ins." },
  { label: "Notifications", text: "Choose which emails you get." },
] as const;

/**
 * The signed-in customer's own details. The customer comes from the verified sub, never from the
 * request, and portal_profile returns only that customer's row.
 */
export async function loadAccount(account: PortalAccount, query: typeof withPortalQuery = withPortalQuery): Promise<AccountModel> {
  const profile = await query(account.customer, (views) => views.profile());
  const company = profile === null || profile.display_name.trim() === "" ? null : profile.display_name;
  return { email: account.email, company };
}
