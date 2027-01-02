import { cookies } from "next/headers";
import { Button, Field, Notice } from "ui";
import { EMAIL_COOKIE } from "../../../auth/cookies";
import { ForgetLists } from "../../../forget-lists";
import { AuthScreen } from "../../auth-screen";
import { submitCode } from "../actions";

export default async function CodePage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const notice = (await searchParams).notice;
  const email = (await cookies()).get(EMAIL_COOKIE)?.value;
  const who = email === undefined || email === "" ? "that address" : email;
  return (
    <AuthScreen strip>
      <ForgetLists />
      <h1 className="auth-title">Check your email</h1>
      <p className="auth-lede">
        If <b>{who}</b> has a Tidemark account, we&apos;ve sent an 8-digit code. It expires in 3 minutes.
      </p>
      {notice === "code" ? (
        <Notice className="auth-notice" tone="error" role="alert">
          That code didn&apos;t work.
        </Notice>
      ) : null}
      <form className="auth-form" action={submitCode}>
        <Field
          kind="text"
          label="Code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{8}"
          maxLength={8}
          required
          autoFocus
        />
        <div className="auth-actions">
          <Button className="full" variant="primary" type="submit">
            Sign in
          </Button>
        </div>
      </form>
      <p className="auth-note">
        <a href="/sign-in">Use a different email</a>
      </p>
    </AuthScreen>
  );
}
