"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button, Field } from "ui";
import { requestCode } from "./actions";
import { PASSKEY_FAILED, PASSKEY_WAITING, signInStep, WORK_EMAIL_FIRST } from "./email";

export function SignInForm({ emailNotice, passkeyNotice }: { emailNotice: boolean; passkeyNotice: boolean }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [emailError, setEmailError] = useState(emailNotice ? WORK_EMAIL_FIRST : "");
  const [passkeyError, setPasskeyError] = useState(passkeyNotice ? PASSKEY_FAILED : "");
  const [waiting, setWaiting] = useState(false);

  function email(): string {
    const field = formRef.current?.elements.namedItem("email");
    return field instanceof HTMLInputElement ? field.value : "";
  }

  function onCode(event: FormEvent<HTMLFormElement>) {
    const step = signInStep("code", email());
    if (step.type === "email") {
      event.preventDefault();
      setEmailError(step.message);
      setPasskeyError("");
    }
  }

  async function onPasskey() {
    const step = signInStep("passkey", email());
    if (step.type !== "passkey") {
      setEmailError(step.message);
      setPasskeyError("");
      return;
    }
    setEmailError("");
    setPasskeyError("");
    setWaiting(true);
    try {
      const started = await fetch("/sign-in/passkey/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: step.email }),
      });
      if (!started.ok) {
        setPasskeyError(PASSKEY_FAILED);
        setWaiting(false);
        return;
      }
      const payload: unknown = await started.json();
      const options = typeof payload === "object" && payload !== null && "options" in payload ? payload.options : null;
      if (options === null || typeof PublicKeyCredential === "undefined") {
        setPasskeyError(PASSKEY_FAILED);
        setWaiting(false);
        return;
      }
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options as PublicKeyCredentialRequestOptionsJSON);
      const credential = await navigator.credentials.get({ publicKey });
      if (credential === null || !("toJSON" in credential) || typeof credential.toJSON !== "function") {
        setPasskeyError(PASSKEY_FAILED);
        setWaiting(false);
        return;
      }
      const finished = await fetch("/sign-in/passkey/finish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(credential.toJSON()),
      });
      if (!finished.ok) {
        setPasskeyError(PASSKEY_FAILED);
        setWaiting(false);
        return;
      }
      const result: unknown = await finished.json();
      const next = typeof result === "object" && result !== null && "next" in result && typeof result.next === "string" ? result.next : "/";
      window.location.href = next === "/passkey" ? "/passkey" : "/";
    } catch {
      setPasskeyError(PASSKEY_FAILED);
      setWaiting(false);
    }
  }

  return (
    <form ref={formRef} className="auth-form" action={requestCode} noValidate onSubmit={onCode}>
      <Field
        kind="text"
        type="email"
        id="email"
        label="Work email"
        name="email"
        autoComplete="username"
        placeholder="you@company.com"
        autoFocus
        {...(emailError === "" ? {} : { error: emailError })}
      />
      <div className="auth-actions">
        <Button className="full" variant="primary" disabled={waiting} onClick={() => void onPasskey()}>
          {waiting ? PASSKEY_WAITING : "Continue with passkey"}
        </Button>
        {passkeyError === "" ? null : (
          <p className="form-error" role="alert">
            {passkeyError}
          </p>
        )}
        <div className="or">or</div>
        <Button className="full" variant="secondary" type="submit">
          Email me a sign-in code
        </Button>
      </div>
    </form>
  );
}
