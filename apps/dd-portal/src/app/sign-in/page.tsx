import { Notice } from "ui";
import { AuthScreen } from "../auth-screen";
import { SignInForm } from "./form";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const notice = (await searchParams).notice;
  return (
    <AuthScreen strip>
      <h1 className="auth-title">Sign in</h1>
      <p className="auth-lede">Customer portal. Accounts are created by invitation.</p>
      {notice === "refused" ? (
        <Notice className="auth-notice" tone="error" role="alert">
          We couldn&apos;t sign you in. Contact us.
        </Notice>
      ) : null}
      <SignInForm emailNotice={notice === "email"} passkeyNotice={notice === "passkey"} />
      <p className="auth-note">
        No account? Accounts come with a Tidemark engagement. <a href="mailto:disputes@tidemark.example">Contact us</a>
      </p>
    </AuthScreen>
  );
}
