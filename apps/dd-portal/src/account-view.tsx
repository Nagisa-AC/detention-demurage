import { Button, Chip, PageTitle, SettingsList, SettingsRow } from "ui";
import { AccountTheme } from "./account-theme";
import { COMING_SOON, type AccountModel } from "./account";
import type { ThemeName } from "./theme";

type SignOutAction = string | ((formData: FormData) => void | Promise<void>);

export function AccountView({ model, theme, signOutAction }: { model: AccountModel; theme: ThemeName; signOutAction: SignOutAction }) {
  return (
    <div className="account">
      <PageTitle eyebrow="Account" title={model.company ?? "Your account"} />
      <SettingsList aria-label="Account settings">
        <SettingsRow
          label="Signed in as"
          action={
            <form action={signOutAction}>
              <Button variant="secondary" type="submit">
                Sign out
              </Button>
            </form>
          }
        >
          {model.email ?? <span className="account-none">Email not on file</span>}
        </SettingsRow>
        <SettingsRow label="Company">{model.company ?? <span className="account-none">Name not on file</span>}</SettingsRow>
        <SettingsRow label="Theme" action={<AccountTheme theme={theme} />}>
          Light or dark. Saved in this browser.
        </SettingsRow>
        {COMING_SOON.map((item) => (
          <SettingsRow key={item.label} label={item.label} action={<Chip tone="tag">Coming soon</Chip>}>
            <span className="account-none">{item.text}</span>
          </SettingsRow>
        ))}
      </SettingsList>
    </div>
  );
}
