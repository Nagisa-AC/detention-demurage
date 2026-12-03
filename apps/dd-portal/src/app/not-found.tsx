import { ButtonLink } from "ui";
import { AuthScreen } from "./auth-screen";

export default function NotFound() {
  return (
    <AuthScreen>
      <h1 className="auth-title">That page isn&apos;t available</h1>
      <p className="auth-lede">It may have moved, or the link may be wrong.</p>
      <ButtonLink className="full-link" variant="secondary" href="/">
        Back to home
      </ButtonLink>
    </AuthScreen>
  );
}
