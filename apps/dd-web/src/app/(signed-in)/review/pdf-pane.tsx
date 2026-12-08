"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { matchingIndexes } from "../../../review-format";

const ATTESTATION = "Marking a page reviewed is your statement that you checked it. It is not proof that it was read.";

const documents = new Map<string, Promise<PDFDocumentProxy>>();

export function PdfPane({
  url,
  pageCount,
  page,
  query,
  queries,
  onPage,
  review,
  caption,
  onShown,
}: {
  url: string;
  pageCount: number;
  page: number;
  query: string;
  queries?: readonly string[];
  onPage: (page: number) => void;
  /** The reviewer's own page acknowledgements. Viewing a page records nothing. */
  review?: { reviewed: readonly number[]; total: number; busy: boolean; onMark: (page: number) => void };
  caption?: string;
  /** Called with the page once it has finished drawing, and with null while it loads or after it failed. */
  onShown?: (page: number | null) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const marked = review?.reviewed.includes(page) === true;
  // The page that last finished drawing. Mark page N reviewed waits for it. Drawing records nothing.
  const [rendered, setRendered] = useState<{ url: string; page: number } | null>(null);
  const ready = rendered !== null && rendered.url === url && rendered.page === page && !failed;
  useEffect(() => {
    onShown?.(ready ? page : null);
  }, [onShown, ready, page]);

  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const measure = (): void => {
      const style = getComputedStyle(frame);
      const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const next = Math.max(0, Math.floor(frame.clientWidth - pad));
      setWidth((current) => (Math.abs(current - next) < 1 ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const layer = layerRef.current;
    if (canvas === null || layer === null || width < 1) return;
    setFailed(false);
    const wanted = queries ?? [query];
    const drawing = drawPage(canvas, layer, url, page, wanted, width, setZoom);
    setRendered(null);
    drawing.done
      .then(() => {
        if (!drawing.cancelled()) setRendered({ url, page });
      })
      .catch(() => {
        if (!drawing.cancelled()) setFailed(true);
      });
    return () => drawing.cancel();
  }, [url, page, query, queries, width]);

  return (
    <div>
      <div className="toolbar">
        <button type="button" className="btn ghost" onClick={() => onPage(page - 1)} disabled={page <= 1}>
          ‹ Prev
        </button>
        <span>
          Page {page} of {pageCount}
          {review === undefined ? "" : ` · Reviewed ${review.reviewed.length} of ${review.total} pages`}
        </span>
        <button type="button" className="btn ghost" onClick={() => onPage(page + 1)} disabled={page >= pageCount}>
          Next ›
        </button>
        <span style={{ marginLeft: "auto" }}>{zoom === null ? "Zoom" : `Zoom ${zoom}%`}</span>
      </div>
      <div className="paper" ref={frameRef} aria-label="Invoice page">
        {failed ? <p className="pdf-error">The page could not be loaded.</p> : null}
        <div className="pdf-stage">
          <canvas ref={canvasRef} />
          <div ref={layerRef} className="textLayer" />
        </div>
      </div>
      {review === undefined ? null : (
        <div className="toolbar">
          <button
            type="button"
            className={marked ? "btn ghost" : "btn"}
            disabled={marked || review.busy || !ready}
            title={ready || marked ? undefined : "The page has to finish loading first."}
            onClick={() => review.onMark(page)}
          >
            {marked ? `Page ${page} reviewed` : `Mark page ${page} reviewed`}
          </button>
          <span>{ATTESTATION}</span>
        </div>
      )}
      <p className="cap">{caption ?? "A blue outline marks where the selected value was read."}</p>
    </div>
  );
}

function loadDocument(url: string): Promise<PDFDocumentProxy> {
  const existing = documents.get(url);
  if (existing !== undefined) return existing;
  const created = (async () => {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) throw new Error("pdf");
    const data = new Uint8Array(await response.arrayBuffer());
    return pdfjs.getDocument({ data }).promise;
  })();
  documents.set(url, created);
  created.catch(() => {
    documents.delete(url);
  });
  return created;
}

function drawPage(
  canvas: HTMLCanvasElement,
  layer: HTMLDivElement,
  url: string,
  page: number,
  queries: readonly string[],
  width: number,
  onZoom: (zoom: number) => void,
): { cancel: () => void; cancelled: () => boolean; done: Promise<void> } {
  let stopped = false;
  let task: { cancel: () => void } | null = null;
  const done = (async () => {
    const pdfjs = await import("pdfjs-dist");
    const doc = await loadDocument(url);
    if (stopped) return;
    const pdfPage = await doc.getPage(page);
    if (stopped) return;
    const base = pdfPage.getViewport({ scale: 1 });
    const scale = width / base.width;
    const viewport = pdfPage.getViewport({ scale });
    const pixelRatio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * pixelRatio);
    canvas.height = Math.floor(viewport.height * pixelRatio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    const stage = layer.parentElement;
    if (stage !== null) {
      stage.style.width = `${viewport.width}px`;
      stage.style.height = `${viewport.height}px`;
    }
    const render = pdfPage.render({
      canvas,
      viewport,
      transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
    });
    task = render;
    await render.promise;
    if (stopped) return;
    onZoom(Math.round(scale * 100));
    layer.replaceChildren();
    layer.style.setProperty("--scale-factor", String(viewport.scale));
    layer.style.setProperty("--user-unit", String(viewport.userUnit));
    layer.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
    layer.style.setProperty("--scale-round-x", "1px");
    layer.style.setProperty("--scale-round-y", "1px");
    const text = await pdfPage.getTextContent();
    if (stopped) return;
    const textLayer = new pdfjs.TextLayer({ textContentSource: text, container: layer, viewport });
    await textLayer.render();
    if (stopped) return;
    const parts = textLayer.textDivs.map((div) => div.textContent ?? "");
    const hits = new Set(queries.flatMap((item) => matchingIndexes(parts, item)));
    textLayer.textDivs.forEach((div, index) => {
      if (hits.has(index)) div.classList.add("hit");
    });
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
