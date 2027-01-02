import { loadAccount } from "../../../account";
import { AccountView } from "../../../account-view";
import { requireAccount } from "../../../auth/session";
import { readTheme } from "../../../theme";
import { AccountError } from "../../../state-views";
import { signOut } from "../../sign-out-action";

export default async function AccountPage() {
  const account = await requireAccount();
  const theme = await readTheme();
  try {
    const model = await loadAccount(account);
    return <AccountView model={model} theme={theme} signOutAction={signOut} />;
  } catch {
    return <AccountError signOutAction={signOut} />;
  }
}
