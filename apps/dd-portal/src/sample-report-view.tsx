"use client";

import { useEffect, useState } from "react";
import { ButtonLink, Notice } from "ui";

type View =
  | { state: "loading" }
  | { state: "ready"; company: string; file: string; url: string }
  | { state: "refused"; message: string };

const REFUSED = "This link has expired or was replaced. Ask us for a new one.";

/**
 * Reads the token from the URL fragment and posts it to /api/sample-report. The report comes back as a PDF and is
 * offered to open or save from this browser; nothing is stored here and nothing is sent anywhere else.
 */
export function SampleReportView() {
  const [view, setView] = useState<View>({ state: "loading" });
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    const token = window.location.hash.replace(/^#/, "");
    void (async () => {
      try {
        const response = await fetch("/api/sample-report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
          cache: "no-store",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
          if (live) setView({ state: "refused", message: typeof body?.error === "string" ? body.error : REFUSED });
          return;
        }
        const company = decodeURIComponent(response.headers.get("x-report-company") ?? "");
        const disposition = response.headers.get("content-disposition") ?? "";
        const file = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "sample-audit-report.pdf";
        const blob = await response.blob();
        url = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
        if (live) setView({ state: "ready", company, file, url });
      } catch {
        if (live) setView({ state: "refused", message: "The report could not be loaded. Check your connection and reload the page." });
      }
    })();
    return () => {
      live = false;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, []);

  if (view.state === "loading") {
    return (
      <div className="sample-card" role="status">
        <p className="sample-done-text">Opening your report…</p>
      </div>
    );
  }
  if (view.state === "refused") {
    return (
      <div className="sample-card">
        <Notice tone="warn" role="alert" title={view.message} />
      </div>
    );
  }
  return (
    <div className="sample-card">
      <p className="sample-done-title">{view.company}</p>
      <p className="sample-done-text">
        The amounts in this report are potential overcharges. Nothing has been disputed with a carrier and nothing has
        been recovered.
      </p>
      <div className="sample-foot">
        <ButtonLink className="sample-button" variant="primary" href={view.url} target="_blank" rel="noopener">
          Open the report
        </ButtonLink>
        <ButtonLink className="sample-button" variant="secondary" href={view.url} download={view.file}>
          Save the PDF
        </ButtonLink>
      </div>
      <p className="sample-note">This link is private. Please do not forward it.</p>
    </div>
  );
}
