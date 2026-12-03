"use client";

import { Button } from "ui";
import { AuthScreen } from "./auth-screen";

export default function ErrorPage({ error, reset }: { error: { digest?: string }; reset: () => void }) {
  void error;
  return (
    <AuthScreen>
      <h1 className="auth-title">Something went wrong</h1>
      <p className="auth-lede">Please try again.</p>
      <Button className="full-link" variant="primary" onClick={() => reset()}>
        Try again
      </Button>
    </AuthScreen>
  );
}
