"use client";

import { useState } from "react";
import { Icon } from "./icons";
import { useListMemory } from "./list-memory";
import { Box, ContainerCards, Empty, Pager } from "./records-view";
import { countOf, matchesText, PAGE_SIZE, type ContainerCard } from "./records";
import { UPLOAD_HREF } from "./shell-links";

type Filter = "" | "findings" | "dispute" | "clean";

const FILTERS: readonly { value: Filter; label: string }[] = [
  { value: "", label: "All containers" },
  { value: "findings", label: "With findings" },
  { value: "dispute", label: "With the carrier" },
  { value: "clean", label: "No issues found" },
];

const PLACEHOLDER = "Container, bill of lading or invoice";

/**
 * The Containers page. The cards are this customer's own; typing and the filter narrow them in the browser.
 * `invoices` is how many invoices the account has: with some and no card, the notes under the list still say
 * where invoices without a usable container number are.
 */
export function ContainerList({ cards, unplaced, invoices }: { cards: readonly ContainerCard[]; unplaced: number; invoices: number }) {
  const [word, setWord] = useState("");
  const [filter, setFilter] = useState<Filter>("");
  const [page, setPage] = useState(1);
  useListMemory("tm.containers", { word, filter, page }, (saved) => {
    if (typeof saved.word === "string") setWord(saved.word);
    if (typeof saved.filter === "string") setFilter(FILTERS.find((item) => item.value === saved.filter)?.value ?? "");
    if (typeof saved.page === "number" && saved.page >= 1) setPage(saved.page);
  });
  const shown = cards.filter((card) => matchesText(word, card.search) && (filter === "" || card.filters[filter]));
  const count = countOf(shown.length, "container");
  const first = Math.min(page, Math.max(1, Math.ceil(shown.length / PAGE_SIZE)));
  const shared = cards.filter((card) => card.shared > 0).length;
  return (
    <div className="w-wrap w-stack w-page">
      <div className="w-title">
        <div>
          <h1>Containers</h1>
          <p className="w-hint">Charges grouped by container number, even across shipments.</p>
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
          <span className="w-sr">Filter by status</span>
          <select
            value={filter}
            onChange={(event) => {
              setFilter(FILTERS.find((item) => item.value === event.target.value)?.value ?? "");
              setPage(1);
            }}
          >
            {FILTERS.map((item) => (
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
            {cards.length === 0 ? (
              <Empty
                title="No containers yet"
                action={
                  <a className="w-btn" href={UPLOAD_HREF}>
                    Upload invoices
                  </a>
                }
              >
                Container numbers appear here once we check your invoices.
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
                      setFilter("");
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
          <>
            <ContainerCards cards={shown.slice((first - 1) * PAGE_SIZE, first * PAGE_SIZE)} />
            <Pager page={first} size={PAGE_SIZE} total={shown.length} unit="containers" onPage={setPage} />
          </>
        )}
      </div>
      <div className="w-sr" aria-live="polite">
        {count} found
      </div>
      {cards.length === 0 && invoices === 0 && unplaced === 0 ? null : (
        <div className="w-footnotes">
          <p className="w-note">
            Only verified container numbers appear here.{" "}
            <a className="w-text" href="/invoices">
              All invoices
            </a>{" "}
            includes bills without a valid number and bills we couldn’t audit.
          </p>
          {shared === 0 ? null : (
            <p className="w-note">
              {shared === 1 ? "1 container has" : `${shared} containers have`} an invoice that also covers another container or has a charge with no container
              number. That invoice’s amounts are in no container total; they are on its invoice page.
            </p>
          )}
          {unplaced === 0 ? null : (
            <p className="w-note">
              Some past disputes or recoveries can’t be placed on a container right now ({countOf(unplaced, "invoice")}). They stay on the Invoices page.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
