"use client";

import { useState } from "react";
import { Icon } from "./icons";
import { useListMemory } from "./list-memory";
import { Box, Empty, InvoiceTable, Pager } from "./records-view";
import { countOf, isBillerFilter, isStatusFilter, matchesStatus, matchesText, PAGE_SIZE, type BillerFilter, type InvoiceRow, type StatusFilter } from "./records";
import { UPLOAD_HREF } from "./shell-links";

const BILLERS: readonly { value: BillerFilter | ""; label: string }[] = [
  { value: "", label: "All billers" },
  { value: "carrier", label: "Carrier" },
  { value: "terminal", label: "Terminal" },
  { value: "trucker", label: "Trucker" },
];

const STATUSES: readonly { value: StatusFilter | ""; label: string }[] = [
  { value: "", label: "All invoices" },
  { value: "findings", label: "With findings" },
  { value: "correct", label: "No issues found" },
  { value: "in-progress", label: "In progress" },
];

const PLACEHOLDER = "Invoice or container number";

/**
 * The Invoices page. The rows are this customer's own, sent with the page; typing and the two filters narrow
 * them here, so an invoice number someone types is never put in the page address. `year` is the current year
 * in Eastern time, from the server.
 */
export function InvoiceList({ rows, year }: { rows: readonly InvoiceRow[]; year: number }) {
  const [word, setWord] = useState("");
  const [biller, setBiller] = useState<BillerFilter | "">("");
  const [status, setStatus] = useState<StatusFilter | "">("");
  const [page, setPage] = useState(1);
  useListMemory("tm.invoices", { word, biller, status, page }, (saved) => {
    if (typeof saved.word === "string") setWord(saved.word);
    if (typeof saved.biller === "string") setBiller(isBillerFilter(saved.biller) ? saved.biller : "");
    if (typeof saved.status === "string") setStatus(isStatusFilter(saved.status) ? saved.status : "");
    if (typeof saved.page === "number" && saved.page >= 1) setPage(saved.page);
  });
  const shown = rows.filter(
    (row) => matchesText(word, [row.invoiceNumber, row.container]) && (biller === "" || row.fromGroup === biller) && (status === "" || matchesStatus(row, status)),
  );
  const count = countOf(shown.length, "invoice");
  const first = Math.min(page, Math.max(1, Math.ceil(shown.length / PAGE_SIZE)));
  const slice = shown.slice((first - 1) * PAGE_SIZE, first * PAGE_SIZE);
  return (
    <div className="w-wrap w-stack w-page">
      <div className="w-title">
        <div>
          <h1>Invoices</h1>
          <p className="w-hint">Every bill you’ve sent us, most recent first.</p>
        </div>
      </div>
      <div className="w-filterrow">
        <label className="w-searchbox">
          <Icon name="Search" />
          <input
            type="search"
            autoComplete="off"
            maxLength={100}
            aria-label={PLACEHOLDER}
            placeholder={PLACEHOLDER}
            value={word}
            onChange={(event) => {
              setWord(event.target.value);
              setPage(1);
            }}
          />
        </label>
        <label className="w-choose">
          <span className="w-sr">Billed by</span>
          <select
            value={biller}
            onChange={(event) => {
              setBiller(isBillerFilter(event.target.value) ? event.target.value : "");
              setPage(1);
            }}
          >
            {BILLERS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="w-choose">
          <span className="w-sr">Filter by status</span>
          <select
            value={status}
            onChange={(event) => {
              setStatus(isStatusFilter(event.target.value) ? event.target.value : "");
              setPage(1);
            }}
          >
            {STATUSES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="w-stack">
        <div className="w-result-note">{count}</div>
        {shown.length === 0 ? (
          <Box>
            {rows.length === 0 ? (
              <Empty
                title="No invoices yet"
                action={
                  <a className="w-btn" href={UPLOAD_HREF}>
                    Upload invoices
                  </a>
                }
              >
                Send a PDF to get started.
              </Empty>
            ) : (
              <Empty
                title="No matches yet"
                action={
                  <button
                    type="button"
                    className="w-btn"
                    onClick={() => {
                      setWord("");
                      setBiller("");
                      setStatus("");
                      setPage(1);
                    }}
                  >
                    Clear filters
                  </button>
                }
              >
                Try another number or clear the filters.
              </Empty>
            )}
          </Box>
        ) : (
          <Box>
            <InvoiceTable rows={slice} year={year} />
            <Pager page={first} size={PAGE_SIZE} total={shown.length} unit="invoices" onPage={setPage} />
          </Box>
        )}
      </div>
      <div className="w-sr" aria-live="polite">
        {count} found
      </div>
      {rows.length === 0 ? null : (
        <p className="w-note">“May not owe” shows open charges we would question. Each day counts once. A dash means the carrier has answered. “Not assessed” means no amount was worked out for that invoice. Confirmed savings are separate.</p>
      )}
    </div>
  );
}
