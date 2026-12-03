"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { Button, ButtonLink } from "ui";
import { reportHref, reportViewHref } from "./report-links";
import { arrowStep, pageUrl, parsePage, scaleFor, stepPage, stepZoom, type Zoom } from "./viewer";

const documents = new Map<string, Promise<PDFDocumentProxy>>();

/**
 * One page of a report at a time, drawn with pdfjs from the inline view route. The page is in the URL
 * (?page=N), so back, forward and refresh keep the place. Only the current page is drawn; the next one is
 * fetched ahead.
 */
export function ReportViewer({ reportNumber }: { reportNumber: string }) {
  const pathname = usePathname();
  const raw = useSearchParams().get("page");
  const url = reportViewHref(reportNumber);
  const sectionRef = useRef<HTMLElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<Zoom>("fit");
  const [shown, setShown] = useState<number | null>(null);
  const pageCount = doc === null ? null : doc.numPages;
  const page = parsePage(raw, pageCount);

  useEffect(() => {
    let live = true;
    loadDocument(url)
      .then((loaded) => {
        if (live) setDoc(loaded);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [url]);

  // An out-of-range or malformed ?page= becomes page 1 in the URL too.
  useEffect(() => {
    if (pageCount !== null && raw !== null && raw !== String(page)) {
      window.history.replaceState(null, "", pageUrl(pathname, page));
    }
  }, [pageCount, raw, page, pathname]);

  const go = useCallback(
    (next: number, fromBottom = false) => {
      if (pageCount === null || next === page) return;
      window.history.pushState(null, "", pageUrl(pathname, next));
      const top = sectionRef.current;
      if (fromBottom && top !== null && top.getBoundingClientRect().top < 0) top.scrollIntoView({ block: "start" });
    },
    [page, pageCount, pathname],
  );

  useEffect(() => {
    if (pageCount === null) return;
    const onKey = (event: KeyboardEvent): void => {
      const delta = arrowStep({
        key: event.key,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        target: event.target instanceof HTMLElement ? event.target : null,
      });
      if (delta === 0) return;
      event.preventDefault();
      go(stepPage(page, delta, pageCount));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, page, pageCount]);

  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const measure = (): void => {
      const style = getComputedStyle(frame);
      const next = Math.floor(frame.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
      setWidth((current) => (Math.abs(current - next) < 1 ? current : Math.max(0, next)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [failed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (doc === null || canvas === null || width < 1) return;
    const drawing = drawPage(doc, page, canvas, zoom, width);
    drawing.done
      .then((scale) => {
        if (!drawing.cancelled()) setShown(Math.round(scale * 100));
      })
      .catch(() => {
        if (!drawing.cancelled()) setFailed(true);
      });
    if (page < doc.numPages) doc.getPage(page + 1).catch(() => undefined);
    return () => drawing.cancel();
  }, [doc, page, zoom, width]);

  if (failed) {
    return (
      <section className="box viewer" aria-label="Report">
        <div className="viewer-failed" role="alert">
          <p>We couldn&apos;t show this report here.</p>
          <ButtonLink variant="primary" href={reportHref(reportNumber, "pdf")}>
            Download PDF
          </ButtonLink>
        </div>
      </section>
    );
  }

  return (
    <section className="box viewer" aria-label="Report" ref={sectionRef}>
      <div className="viewer-bar">
        <PageControls page={page} pageCount={pageCount} onPage={(next) => go(next)} live />
        <div className="viewer-zoom" role="group" aria-label="Zoom">
          <Button
            variant="secondary"
            aria-label="Zoom out"
            disabled={shown === null}
            onClick={() => setZoom(stepZoom(shown ?? 100, -1))}
          >
            −
          </Button>
          <Button
            variant="quiet"
            className="viewer-percent"
            aria-label={zoom === "fit" ? `Zoom ${shown ?? ""}%, fitted to width` : `Zoom ${shown ?? ""}%. Fit to width`}
            aria-pressed={zoom === "fit"}
            disabled={shown === null}
            onClick={() => setZoom("fit")}
          >
            {shown === null ? "—" : `${shown}%`}
          </Button>
          <Button
            variant="secondary"
            aria-label="Zoom in"
            disabled={shown === null}
            onClick={() => setZoom(stepZoom(shown ?? 100, 1))}
          >
            +
          </Button>
        </div>
      </div>
      <div className="viewer-frame" ref={frameRef}>
        <canvas
          ref={canvasRef}
          className="viewer-page"
          role="img"
          aria-label={pageCount === null ? `Report ${reportNumber}, loading` : `Report ${reportNumber}, page ${page} of ${pageCount}`}
        />
      </div>
      <div className="viewer-bar viewer-bar-bottom">
        <PageControls page={page} pageCount={pageCount} onPage={(next) => go(next, true)} />
      </div>
    </section>
  );
}

/** ← Previous, "Page 2 of 6", Next →. Previous is off on the first page and Next on the last. */
export function PageControls({
  page,
  pageCount,
  onPage,
  live = false,
}: {
  page: number;
  pageCount: number | null;
  onPage: (page: number) => void;
  live?: boolean;
}) {
  const last = pageCount ?? 1;
  return (
    <div className="viewer-pages">
      <Button variant="secondary" disabled={pageCount === null || page <= 1} onClick={() => onPage(stepPage(page, -1, last))}>
        ← Previous
      </Button>
      <span className="viewer-count" aria-live={live ? "polite" : undefined}>
        {pageCount === null ? "Loading…" : `Page ${page} of ${pageCount}`}
      </span>
      <Button variant="secondary" disabled={pageCount === null || page >= last} onClick={() => onPage(stepPage(page, 1, last))}>
        Next →
      </Button>
    </div>
  );
}

function loadDocument(url: string): Promise<PDFDocumentProxy> {
  const existing = documents.get(url);
  if (existing !== undefined) return existing;
  const created = (async () => {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error("pdf");
    const data = new Uint8Array(await response.arrayBuffer());
    return pdfjs.getDocument({ data }).promise;
  })();
  documents.set(url, created);
  created.catch(() => documents.delete(url));
  return created;
}

function drawPage(
  doc: PDFDocumentProxy,
  page: number,
  canvas: HTMLCanvasElement,
  zoom: Zoom,
  width: number,
): { cancel: () => void; cancelled: () => boolean; done: Promise<number> } {
  let stopped = false;
  let task: { cancel: () => void } | null = null;
  const done = (async () => {
    const pdfPage = await doc.getPage(page);
    const scale = scaleFor(zoom, pdfPage.getViewport({ scale: 1 }).width, width);
    if (stopped) return scale;
    const viewport = pdfPage.getViewport({ scale });
    const ratio = window.devicePixelRatio || 1;
    // Drawn off screen first, so the old page stays until the new one is ready.
    const scratch = document.createElement("canvas");
    scratch.width = Math.floor(viewport.width * ratio);
    scratch.height = Math.floor(viewport.height * ratio);
    const render = pdfPage.render({
      canvas: scratch,
      viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
    });
    task = render;
    await render.promise;
    if (stopped) return scale;
    canvas.width = scratch.width;
    canvas.height = scratch.height;
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    canvas.getContext("2d")?.drawImage(scratch, 0, 0);
    return scale;
  })();
  return {
    cancel: () => {
      stopped = true;
      task?.cancel();
    },
    cancelled: () => stopped,
    done,
  };
}
