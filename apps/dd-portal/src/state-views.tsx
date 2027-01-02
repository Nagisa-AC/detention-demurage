import { Button, Notice, PageTitle } from "ui";
import { Box, Empty } from "./records-view";

/** A record that isn't in this account: a wrong link, or someone else's invoice or container. */
export function MissingRecord() {
  return (
    <div className="w-wrap w-stack w-page w-letter">
      <Box>
        <Empty
          level={1}
          title="That record isn’t here."
          action={
            <a className="w-btn" href="/">
              Back to overview
            </a>
          }
        >
          Check the link or return to your overview.
        </Empty>
      </Box>
    </div>
  );
}

/** A page whose records could not be read. `retry` is the page's own address, so "Try again" reads it again. */
export function LoadError({ retry }: { retry: string }) {
  return (
    <div className="w-wrap w-stack w-page w-letter">
      <Box>
        <div role="alert">
          <Empty
            level={1}
            title="We couldn’t load your invoices."
            action={
              <a className="w-btn w-primary" href={retry}>
                Try again
              </a>
            }
          >
            Your account hasn’t changed. Please try again.
          </Empty>
        </div>
      </Box>
    </div>
  );
}

type SignOutAction = string | ((formData: FormData) => void | Promise<void>);

/**
 * The Account page when its details could not be read. Sign out is on this page and nowhere else, so it
 * stays here: it needs nothing that failed to load.
 */
export function AccountError({ signOutAction }: { signOutAction: SignOutAction }) {
  return (
    <div className="account">
      <PageTitle eyebrow="Account" title="Your account" />
      <Notice tone="error" role="alert" title="We couldn’t load your account.">
        Your account hasn’t changed. Please try again. You can still sign out.
      </Notice>
      <form action={signOutAction} className="account-signout">
        <Button variant="secondary" type="submit">
          Sign out
        </Button>
      </form>
    </div>
  );
}

/** Shown while a workspace page is being read. */
export function Loading() {
  return (
    <div className="w-wrap w-page">
      <p className="w-loading" role="status">
        Loading…
      </p>
    </div>
  );
}
