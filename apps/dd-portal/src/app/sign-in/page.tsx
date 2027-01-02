import { Notice } from "ui";
import { sampleLinks } from "../../sample-audit";
import { ForgetLists } from "../../forget-lists";
import { AuthScreen } from "../auth-screen";
import { SignInForm } from "./form";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const notice = (await searchParams).notice;
  // The audits address from the deployment's settings (SAMPLE_AUDIT_FROM). Without one, no contact link is shown.
  const contact = sampleLinks(process.env).email;
  return (
    <AuthScreen strip>
      <ForgetLists />
      <h1 className="auth-title">Sign in</h1>
      <p className="auth-lede">Customer portal. Accounts are created by invitation.</p>
      {notice === "refused" ? (
        <Notice className="auth-notice" tone="error" role="alert">
          We couldn&apos;t sign you in. Contact us.
        </Notice>
      ) : null}
      <SignInForm emailNotice={notice === "email"} passkeyNotice={notice === "passkey"} />
      <p className="auth-note">
        No account? Accounts come with a Tidemark engagement.
        {contact === null ? null : (
          <>
            {" "}
            <a href={`mailto:${contact}`}>Contact us</a>
          </>
        )}
      </p>
    </AuthScreen>
  );
}
