import { Button, ButtonLink } from "ui";
import { AuthScreen } from "../auth-screen";
import { skipPasskey } from "./actions";
import { CreatePasskey } from "./create-passkey";

/** Drawn as O02. The "Step 1 of 3" and its bar are left out until the other onboarding steps exist. */
export function PasskeySetup({ headline, email }: { headline: string; email: string }) {
  return (
    <AuthScreen headline={headline}>
      <h1 className="auth-title">Set up a passkey</h1>
      <p className="auth-lede">Sign in with Face ID, Touch ID or Windows Hello on this device. No password to remember or leak.</p>
      <p className="auth-who">{email}</p>
      <CreatePasskey />
      <form action={skipPasskey}>
        <Button className="full-quiet" variant="quiet" type="submit">
          Use a code sent to my email instead
        </Button>
      </form>
    </AuthScreen>
  );
}

export function PasskeyReady({ headline }: { headline: string }) {
  return (
    <AuthScreen headline={headline}>
      <span className="auth-done" aria-hidden="true">
        ✓
      </span>
      <h1 className="auth-title">You&apos;re all set</h1>
      <p className="auth-lede">Next time, choose &ldquo;Continue with passkey.&rdquo;</p>
      <ButtonLink className="full-link" variant="primary" href="/">
        Go to your portal
      </ButtonLink>
    </AuthScreen>
  );
}
