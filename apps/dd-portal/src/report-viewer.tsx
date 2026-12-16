"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { Button, ButtonLink } from "ui";
import { reportHref, reportViewHref } from "./report-links";
import { arrowStep, pageUrl, parsePage, scaleFor, stepPage, stepZoom, type ViewerBox, type Zoom } from "./viewer";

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
  const [box, setBox] = useState<ViewerBox | null>(null);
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
    const coarse = window.matchMedia("(pointer: coarse)");
    const measure = (): void => {
      const style = getComputedStyle(frame);
      const canvas = canvasRef.current;
      // The page's side borders take width too, so a fitted page never scrolls sideways.
      const sides = canvas === null ? null : getComputedStyle(canvas);
      const next: ViewerBox = {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        frameTop: Math.round(frame.getBoundingClientRect().top + window.scrollY),
        frameWidth: frame.clientWidth,
        padX:
          parseFloat(style.paddingLeft) +
          parseFloat(style.paddingRight) +
          (sides === null ? 0 : parseFloat(sides.borderLeftWidth) + parseFloat(sides.borderRightWidth)),
        padY: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
        touch: coarse.matches,
      };
      setBox((current) => (current !== null && sameBox(current, next) ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    window.addEventListener("resize", measure);
    coarse.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      coarse.removeEventListener("change", measure);
    };
  }, [failed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (doc === null || canvas === null || box === null || box.frameWidth < 1) return;
    const drawing = drawPage(doc, page, canvas, zoom, box);
    drawing.done
      .then((scale) => {
        if (!drawing.cancelled()) setShown(Math.round(scale * 100));
      })
      .catch(() => {
        if (!drawing.cancelled()) setFailed(true);
      });
    if (page < doc.numPages) doc.getPage(page + 1).catch(() => undefined);
    return () => drawing.cancel();
  }, [doc, page, zoom, box]);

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
            aria-label={zoom === "fit" ? `Zoom ${shown ?? ""}%, fitted` : `Zoom ${shown ?? ""}%. Fit to screen`}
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
  box: ViewerBox,
): { cancel: () => void; cancelled: () => boolean; done: Promise<number> } {
  let stopped = false;
  let task: { cancel: () => void } | null = null;
  const done = (async () => {
    const pdfPage = await doc.getPage(page);
    const base = pdfPage.getViewport({ scale: 1 });
    const scale = scaleFor(zoom, { width: base.width, height: base.height }, box);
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

function sameBox(left: ViewerBox, right: ViewerBox): boolean {
  return (
    left.viewportWidth === right.viewportWidth &&
    left.viewportHeight === right.viewportHeight &&
    Math.abs(left.frameTop - right.frameTop) < 1 &&
    Math.abs(left.frameWidth - right.frameWidth) < 1 &&
    left.padX === right.padX &&
    left.padY === right.padY &&
    left.touch === right.touch
  );
}
