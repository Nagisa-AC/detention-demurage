import { useEffect, useMemo, useReducer, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ContainerRecord } from "./ContainerRecord";
import { initialPortal, pageName, parsePath, portalReducer, rootOf, type PortalAction, type PortalPage, type PortalState } from "./portal-state";
import { Containers, Detail, Disputes, InvoicePage, Overview, Portal as PortalProvider, Reports, Results, Upload, usePortal, type PortalContext } from "./portal-views";
import { Icon } from "./icons";
import { customer, sampleCsv } from "./sample-data";
import s from "./home.module.css";

const navPages: [PortalPage, string][] = [["overview", "Overview"], ["containers", "Containers"], ["invoices", "Invoices"], ["disputes", "Disputes"], ["reports", "Reports"]];

/** The Tidemark mark and name, sized by the portal bar. */
function Mark() {
  return (
    <span className={s.tmLogo}>
      <svg className={s.tmMark} viewBox="0 0 46 46" aria-hidden="true">
        <circle cx="23" cy="23" r="22" fill="var(--tm-mark-circle)" />
        <path d="M8 26c5-4 10 4 15 0s10 4 15 0" stroke="var(--tm-mark-wave)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        <path d="M8 32c5-4 10 4 15 0s10 4 15 0" stroke="var(--tm-mark-wave-2)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        <path d="M23 9v12" stroke="var(--tm-mark-mast)" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
      <span className={s.tmWordmark}>Tidemark</span>
    </span>
  );
}

/** Hands the visitor a CSV made in the page from the sample records. Nothing is requested or stored. */
function downloadCsv(csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "Tidemark-sample-audit.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A bar menu that closes on Escape, on a click outside and when focus leaves it. */
function BarMenu({ className, label, children }: { className: string | undefined; label: string; children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeIfOutside = (event: Event) => {
      const element = menu.current;
      if (element?.open && event.target instanceof Node && !element.contains(event.target)) element.open = false;
    };
    document.addEventListener("click", closeIfOutside);
    document.addEventListener("focusin", closeIfOutside);
    return () => {
      document.removeEventListener("click", closeIfOutside);
      document.removeEventListener("focusin", closeIfOutside);
    };
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDetailsElement>) => {
    const element = menu.current;
    if (event.key !== "Escape" || !element?.open) return;
    element.open = false;
    element.querySelector("summary")?.focus();
  };
  // Choosing an item closes the menu.
  const onClick = (event: MouseEvent<HTMLDetailsElement>) => {
    if (event.target instanceof Element && event.target.closest("button") && menu.current) menu.current.open = false;
  };
  return (
    <details className={className} ref={menu} onKeyDown={onKeyDown} onClick={onClick}>
      <summary>{label}</summary>
      <div className={s.portalMenu}>{children}</div>
    </details>
  );
}

function View({ state, onDownload }: { state: PortalState; onDownload: () => void }) {
  const { view, key, tab } = parsePath(state.path);
  if (view === "overview") return <Overview />;
  if (view === "container") return <ContainerRecord id={key} tab={tab} preview={state.preview} />;
  const before = state.previous.at(-1);
  const pages: Record<string, ReactNode> = {
    invoices: <InvoicePage />, containers: <Containers />, disputes: <Disputes />, detail: view === "detail" ? <Detail id={key} /> : null,
    reports: <Reports onDownload={onDownload} />, upload: <Upload />, search: <Results term={state.search} />,
  };
  return (
    // The key restarts the short entrance animation on each new view.
    <div className={`${s.pWidth} ${s.sectionBody}`} key={state.path}>
      {before && view !== "search" ? <BackButton to={before} /> : null}
      {pages[view]}
    </div>
  );
}

function BackButton({ to }: { to: string }) {
  const { dispatch } = usePortal();
  return <button type="button" className={`${s.textLink} ${s.backPage}`} onClick={() => dispatch({ type: "back" })}><Icon name="ChevronLeft" size={16} />Back to {pageName(to)}</button>;
}

export type PortalHandle = { dispatch: (action: PortalAction) => void };

/**
 * The clickable sample of the customer portal. It shows fixed sample records only: it calls nothing, sends
 * nothing and stores nothing, and a reload starts it over. The first view is in the page's HTML.
 */
export function SamplePortal({ sampleAuditHref, handle }: { sampleAuditHref: string; handle: { current: PortalHandle | null } }) {
  const [state, dispatch] = useReducer(portalReducer, initialPortal);
  const section = useRef<HTMLElement>(null);
  const record = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const find = useRef<HTMLButtonElement>(null);
  const root = rootOf(state.path);
  const context = useMemo<PortalContext>(() => ({ approved: state.approved, dispatch, sampleAuditHref }), [state.approved, sampleAuditHref]);

  useEffect(() => {
    handle.current = { dispatch };
    return () => {
      handle.current = null;
    };
  }, [handle]);

  // After a move, put focus on the new view and bring the portal's top into sight.
  useEffect(() => {
    if (state.focus === 0) return;
    record.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [state.focus]);

  const wasOpen = useRef(false);
  useEffect(() => {
    if (state.searchOpen && !wasOpen.current) search.current?.focus({ preventScroll: true });
    wasOpen.current = state.searchOpen;
  }, [state.searchOpen]);

  const closeSearch = () => {
    dispatch({ type: "closeSearch" });
    find.current?.focus({ preventScroll: true });
  };
  const page = (name: PortalPage) => () => dispatch({ type: "page", page: name });
  const current = (name: string) => (root === name ? ("page" as const) : undefined);

  return (
    <PortalProvider.Provider value={context}>
      <section className={s.shot} id="portal" aria-label="Interactive sample of the Tidemark customer portal" ref={section}>
        <div className={s.portalBar}>
          <div className={`${s.pWidth} ${s.barContent}`}>
            <button type="button" className={s.portalBrand} aria-label="Portal home" onClick={page("overview")}><Mark /></button>
            <nav aria-label="Sample portal">
              {navPages.map(([name, label]) => <button key={name} type="button" aria-current={current(name)} onClick={page(name)}>{label}</button>)}
            </nav>
            <div className={s.portalTools}>
              <button
                type="button" className={s.findRecord} ref={find} aria-controls="portalSearch" aria-expanded={state.searchOpen}
                aria-label={state.searchOpen ? "Close search" : "Search invoices and containers"} title={state.searchOpen ? "Close search" : "Search"}
                onClick={() => (state.searchOpen ? closeSearch() : dispatch({ type: "openSearch" }))}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></svg>
              </button>
              <input
                type="search" id="portalSearch" ref={search} hidden={!state.searchOpen} autoComplete="off" aria-label="Search by invoice, container or carrier"
                placeholder="Invoice, container or carrier" value={state.search}
                onChange={(event) => dispatch({ type: "search", value: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  closeSearch();
                }}
              />
              <BarMenu className={s.workspaceMenu} label={customer}>
                <strong>{customer}</strong>
                <button type="button" onClick={page("containers")}>Containers</button>
                <button type="button" onClick={page("invoices")}>Invoices</button>
                <button type="button" onClick={page("reports")}>Reports</button>
              </BarMenu>
              <button type="button" className={s.uploadDemo} aria-label="Upload invoices" aria-current={current("upload")} onClick={page("upload")}>
                <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12M8 2v12" stroke="currentColor" strokeWidth="1.4" /></svg>Upload
              </button>
              <BarMenu className={s.userMenu} label="Maya">
                <strong>Maya Chen</strong>
                <span>{customer} · Dispute approver</span>
                <button type="button" onClick={page("overview")}>Overview</button>
                <button type="button" onClick={() => dispatch({ type: "reset" })}>Reset demo</button>
              </BarMenu>
            </div>
          </div>
        </div>
        <div id="record" tabIndex={-1} ref={record}><View state={state} onDownload={() => downloadCsv(sampleCsv(state.approved))} /></div>
        <div className={s.screenreader} role="status">{state.message}</div>
        <noscript>Turn on JavaScript to explore the sample invoices.</noscript>
      </section>
      <div className={s.shotCaption}>
        <span>Example account with made-up companies. No emails are sent.</span>
        <button type="button" onClick={() => dispatch({ type: "reset" })}>Reset demo</button>
        <span className={s.carrierCoverage}>We check invoices from Maersk, MSC, Hapag-Lloyd, CMA CGM and other carriers.</span>
      </div>
    </PortalProvider.Provider>
  );
}
