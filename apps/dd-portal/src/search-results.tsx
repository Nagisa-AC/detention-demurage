"use client";

import { useEffect, useState } from "react";
import { Box, ContainerCards, Empty, InvoiceTable, Pager } from "./records-view";
import { countOf, PAGE_SIZE, searchContainers, searchInvoices, type SearchIndex } from "./records";

/** What the search at the top found, in place of the page: containers first, then invoices. */
export function SearchResults({
  index,
  word,
  onSaid,
  onRetry,
}: {
  index: SearchIndex | "loading" | "failed";
  word: string;
  onSaid: (text: string) => void;
  onRetry: () => void;
}) {
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [word]);
  const ready = typeof index === "object";
  const containers = ready ? searchContainers(index.containers, word) : [];
  const invoices = ready ? searchInvoices(index.invoices, word) : [];
  const count = `${countOf(invoices.length, "invoice")} and ${countOf(containers.length, "container")}`;
  useEffect(() => {
    if (ready) onSaid(`${count} found`);
  }, [ready, count, onSaid]);

  const total = containers.length + invoices.length;
  const start = (Math.min(page, Math.max(1, Math.ceil(total / PAGE_SIZE))) - 1) * PAGE_SIZE;
  const someContainers = containers.slice(start, start + PAGE_SIZE);
  const someInvoices = invoices.slice(Math.max(0, start - containers.length), Math.max(0, start + PAGE_SIZE - containers.length));
  return (
    <div className="w-wrap w-stack w-page">
      <div className="w-title">
        <div>
          <h1>Search results</h1>
        </div>
      </div>
      <div className="w-stack">
        {index === "loading" ? (
          <p className="w-loading" role="status">
            Searching…
          </p>
        ) : index === "failed" ? (
          <Box>
            <Empty
              title="We couldn’t load your invoices."
              action={
                <button type="button" className="w-btn w-primary" onClick={onRetry}>
                  Try again
                </button>
              }
            >
              Your account hasn’t changed. Please try again.
            </Empty>
          </Box>
        ) : total === 0 ? (
          <Box>
            <Empty title="No matching records">Check the spelling or try an invoice or container number.</Empty>
          </Box>
        ) : (
          <>
            <div className="w-result-note">{count}</div>
            {someContainers.length === 0 ? null : <ContainerCards cards={someContainers} />}
            {someInvoices.length === 0 ? null : (
              <Box title="Invoices">
                <InvoiceTable rows={someInvoices} year={index.year} />
              </Box>
            )}
            <Pager page={start / PAGE_SIZE + 1} size={PAGE_SIZE} total={total} unit="results" onPage={setPage} />
          </>
        )}
      </div>
    </div>
  );
}
