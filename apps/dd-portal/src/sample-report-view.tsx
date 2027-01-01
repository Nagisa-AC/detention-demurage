"use client";

import { readSampleSummary, type SampleSummary } from "dd-core/sample-summary";
import { useEffect, useState } from "react";
import { Notice } from "ui";
import { SampleReportResult } from "./sample-report-result";

type View =
  | { state: "loading" }
  | { state: "ready"; company: string; file: string; url: string; summary: SampleSummary | null }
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
        const bytes = await response.arrayBuffer();
        url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
        // The result shown is the one inside this PDF, so the page and the PDF are always the same report. An older
        // report has none, and the page then offers the PDF alone.
        const summary = readSampleSummary(new Uint8Array(bytes), file.replace(/\.pdf$/, ""));
        if (live) setView({ state: "ready", company, file, url, summary });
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
  return <SampleReportResult company={view.company} file={view.file} url={view.url} summary={view.summary} />;
}
