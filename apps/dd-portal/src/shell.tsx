"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { readSearchIndex } from "./app/search-action";
import { Icon } from "./icons";
import { keepOnly, ListSession, pageChanged } from "./list-memory";
import { ACCOUNT_HREF, UPLOAD_HREF } from "./shell-links";
import type { SearchIndex } from "./records";
import { SearchResults } from "./search-results";

/** The pages in the bar. Upload is the button beside them, and Account is at the right. */
export const NAV = [
  { href: "/", label: "Overview" },
  { href: "/containers", label: "Containers" },
  { href: "/invoices", label: "Invoices" },
  { href: "/disputes", label: "Disputes" },
  { href: "/reports", label: "Reports" },
] as const;

/** Upload stays in the bar at every width, one tap away. Account is at the right. */
export { ACCOUNT_HREF, UPLOAD_HREF };

export type NavLink = { href: string; label: string; current: boolean };

export function navLinks(path: string): NavLink[] {
  return NAV.map((item) => ({
    href: item.href,
    label: item.label,
    current: item.href === "/" ? path === "/" : path === item.href || path.startsWith(`${item.href}/`),
  }));
}

/** Overview, Containers and Invoices are drawn in the new design; the other pages keep the kit's page styles. */
export function isWorkspacePath(path: string): boolean {
  return path === "/" || ["/containers", "/invoices"].some((root) => path === root || path.startsWith(`${root}/`));
}

/** loading: the records are being read. failed: they could not be read. */
type Index = SearchIndex | "loading" | "failed";

/**
 * The frame around every signed-in page: the bar, the menu on a phone, and search. Search and the menu open
 * in place under the bar, never as a side panel. What someone types in search stays in the browser: the
 * customer's own records are read once when search opens, and matched here.
 */
export function Shell({ company, listSession = null, children }: { company: string; listSession?: string | null; children: ReactNode }) {
  const path = usePathname() ?? "/";
  const links = navLinks(path);
  const [menu, setMenu] = useState(false);
  const [searching, setSearching] = useState(false);
  const [word, setWord] = useState("");
  const [index, setIndex] = useState<Index>("loading");
  const [said, setSaid] = useState("");
  const main = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const find = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const shown = useRef(path);

  // A new page: close the menu and search, and move focus to the page so a keyboard starts at its top.
  useEffect(() => {
    if (shown.current === path) return;
    shown.current = path;
    setMenu(false);
    setSearching(false);
    setWord("");
    main.current?.focus({ preventScroll: true });
    // After the new page's own effects: a list reads whether it was reached by Back before this clears it.
    pageChanged();
  }, [path]);

  function load() {
    const mine = ++request.current;
    setIndex("loading");
    readSearchIndex().then(
      (found) => {
        if (request.current === mine) setIndex(found ?? "failed");
      },
      () => {
        if (request.current === mine) setIndex("failed");
      },
    );
  }

  function openSearch() {
    setMenu(false);
    setSearching(true);
    load();
    // The field is drawn by this state change, so focus waits for it.
    requestAnimationFrame(() => input.current?.focus());
  }

  function closeSearch() {
    request.current += 1;
    setSearching(false);
    setWord("");
    setSaid("");
    find.current?.focus();
  }

  /** A page's link was chosen. The page may be the one already open, so nothing else would close search or the menu. */
  function chosePage() {
    request.current += 1;
    setSearching(false);
    setWord("");
    setSaid("");
    setMenu(false);
  }

  const term = word.trim();
  const results = searching && term !== "";
  const workspace = isWorkspacePath(path);

  // Filters another session saved in this tab are removed as soon as this session draws.
  useEffect(() => keepOnly(listSession), [listSession]);

  return (
    <ListSession.Provider value={listSession}>
      <a className="w-skip" href="#main">
        Skip to content
      </a>
      <header
        className="w-top"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          if (searching) closeSearch();
          else if (menu) {
            setMenu(false);
            menuButton.current?.focus();
          }
        }}
      >
        <div className="w-bar">
          <Link href="/" className="w-brand" onClick={chosePage}>
            {/* The tab icon, served by this app. */}
            <img src="/icon.svg" width={29} height={29} alt="" />
            Tidemark
          </Link>
          <nav className="w-desk" aria-label="Workspace">
            {links.map((link) => (
              <Link key={link.href} href={link.href} aria-current={link.current ? "page" : undefined} onClick={chosePage}>
                {link.label}
              </Link>
            ))}
          </nav>
          <div className="w-tools">
            <button
              ref={find}
              type="button"
              className="w-icon"
              aria-label="Search invoices and containers"
              aria-controls="w-searchbar"
              aria-expanded={searching}
              onClick={() => (searching ? closeSearch() : openSearch())}
            >
              <Icon name="Search" size={19} />
            </button>
            <Link href={ACCOUNT_HREF} className="w-company" aria-label={`Account for ${company}`} onClick={chosePage}>
              <span>{company}</span>
            </Link>
            <Link href={UPLOAD_HREF} className="w-upload" aria-current={path === UPLOAD_HREF ? "page" : undefined} onClick={chosePage}>
              <Icon name="Upload" size={16} />
              Upload
            </Link>
            <Link href={ACCOUNT_HREF} className="w-profile" aria-label="Account" aria-current={path === ACCOUNT_HREF ? "page" : undefined} onClick={chosePage}>
              <Icon name="UserRound" size={17} />
              <span>Account</span>
            </Link>
            <button
              ref={menuButton}
              type="button"
              className="w-icon w-mobnav"
              aria-label="Menu"
              aria-controls="w-navlinks"
              aria-expanded={menu}
              onClick={() => {
                if (searching) closeSearch();
                setMenu(!menu);
              }}
            >
              <Icon name="Menu" size={21} />
            </button>
          </div>
        </div>
        <nav id="w-navlinks" className="w-navlinks" hidden={!menu} aria-label="Workspace pages">
          {links.map((link) => (
            <Link key={link.href} href={link.href} aria-current={link.current ? "page" : undefined} onClick={chosePage}>
              {link.label}
            </Link>
          ))}
          <Link href={ACCOUNT_HREF} aria-current={path === ACCOUNT_HREF ? "page" : undefined} onClick={chosePage}>
            Account
          </Link>
        </nav>
        <div id="w-searchbar" className="w-searchbar" hidden={!searching}>
          <div className="w-wrap w-searchbox" role="search">
            <Icon name="Search" size={20} />
            <input
              ref={input}
              type="search"
              autoComplete="off"
              maxLength={100}
              aria-label="Search by invoice number, company, container or bill of lading"
              placeholder="Invoice, company, container or bill of lading"
              value={word}
              onChange={(event) => {
                setWord(event.target.value);
                if (event.target.value.trim() === "") setSaid("Search cleared");
              }}
            />
            <button type="button" className="w-close" onClick={closeSearch}>
              Close
            </button>
          </div>
        </div>
      </header>
      <main id="main" ref={main} tabIndex={-1} className="w-frame">
        {/* The page stays in place under the results, so closing search returns to it as it was. */}
        <div className={workspace ? "w-main" : "wrap w-classic"} hidden={results}>
          {children}
        </div>
        {results ? (
          <div className="w-main">
            <SearchResults index={index} word={term} onSaid={setSaid} onRetry={load} />
          </div>
        ) : null}
      </main>
      <div className="w-sr" aria-live="polite">
        {said}
      </div>
    </ListSession.Provider>
  );
}
