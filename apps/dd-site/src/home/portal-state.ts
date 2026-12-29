/**
 * Where the sample portal is and how it got there. One pure reducer: every action stays on this page.
 * Paths: "overview", "invoices", "containers", "disputes", "reports", "upload", "search",
 * "detail/<invoice id>" and "container/<container id>[/<tab>]".
 */
import { byStatus, canApprove, count, invoice, invoices, statusOf, statuses, usd, type Approved, type Invoice } from "./sample-data";

export const openingRecord = "container/TSTU3001009";

export type RecordTab = "record" | "invoices" | "evidence" | "disputes";
export type PortalPage = "overview" | "invoices" | "containers" | "disputes" | "reports" | "upload";

export type PortalState = {
  path: string;
  /** The pages behind this one, oldest first, for "Back to …". */
  previous: readonly string[];
  approved: Approved;
  search: string;
  searchOpen: boolean;
  /** The first view shows the top of the record and "Show more" on narrow screens. */
  preview: boolean;
  /** What the status region announces. */
  message: string;
  /** Goes up when a change should move focus to the view. */
  focus: number;
};

export type PortalAction =
  | { type: "page"; page: PortalPage }
  | { type: "go"; path: string }
  | { type: "tab"; tab: RecordTab }
  | { type: "back" }
  | { type: "more" }
  | { type: "search"; value: string }
  | { type: "openSearch" }
  | { type: "closeSearch" }
  | { type: "approve"; id: string }
  | { type: "readDispute" }
  | { type: "reset" };

export const initialPortal: PortalState = {
  path: openingRecord,
  previous: [],
  approved: new Set(),
  search: "",
  searchOpen: false,
  preview: true,
  message: "",
  focus: 0,
};

export function parsePath(path: string): { view: string; key: string; tab: RecordTab } {
  const [view = "", key = "", tab = "record"] = path.split("/");
  return { view, key, tab: tab as RecordTab };
}

/** The top-level page a path belongs to, for the highlighted nav item. */
export function rootOf(path: string): string {
  const { view, key } = parsePath(path);
  if (view === "detail") return invoice(key).flagged ? "disputes" : "invoices";
  if (view === "container") return "containers";
  if (view === "search") return "invoices";
  return view;
}

const pageNames: Record<string, string> = {
  overview: "Overview", invoices: "Invoices", containers: "Containers", disputes: "Disputes", reports: "Reports",
  search: "results", upload: "Upload invoices", detail: "invoice", container: "container",
};

/** "Back to <this>". */
export function pageName(path: string): string {
  return pageNames[parsePath(path).view] ?? "";
}

export function detailTitle(item: Invoice): string {
  return item.title ?? `${item.name} · Correct bill`;
}

/** The view's main heading, which the status region announces after a move. */
export function heading(path: string): string {
  const { view, key } = parsePath(path);
  if (view === "overview") return "Good morning, Maya";
  if (view === "container") return key;
  if (view === "detail") return detailTitle(invoice(key));
  if (view === "search") return "Search results";
  return pageNames[view] ?? "";
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

export function searchMatches(term: string, approved: Approved): Invoice[] {
  const wanted = normalize(term);
  return invoices.filter((item) =>
    [item.name, item.id, item.container, statuses[statusOf(item, approved)], item.title ?? "", item.charge ?? "", `${item.kind} invoice`].some((value) => normalize(value).includes(wanted)),
  );
}

type Move = { focus?: boolean; reset?: boolean; back?: boolean; message?: string; preview?: boolean };

/** Go to a path. Mirrors the design: a move remembers where it came from unless it resets or goes back. */
function move(state: PortalState, path: string, { focus = true, reset = false, back = false, message = "", preview = false }: Move = {}): PortalState {
  const previous = reset ? [] : !back && path !== state.path ? [...state.previous, state.path] : state.previous;
  const { view } = parsePath(path);
  const leftSearch = view !== "search" && !previous.includes("search");
  return {
    ...state,
    path,
    previous,
    preview,
    search: leftSearch ? "" : state.search,
    searchOpen: leftSearch && focus ? false : state.searchOpen,
    message: view === "search" ? count(searchMatches(state.search, state.approved).length, "matching invoice") : message || heading(path),
    focus: focus ? state.focus + 1 : state.focus,
  };
}

function goBack(state: PortalState): PortalState {
  const previous = state.previous.slice(0, -1);
  return move({ ...state, previous }, state.previous.at(-1) ?? openingRecord, { back: true });
}

function clearSearch(state: PortalState): PortalState {
  const at = state.previous.indexOf("search");
  const cleared = { ...state, search: "", previous: at === -1 ? state.previous : state.previous.slice(0, at) };
  const { view } = parsePath(state.path);
  return view === "search" || view === "detail" || view === "container" ? goBack(cleared) : cleared;
}

export function portalReducer(state: PortalState, action: PortalAction): PortalState {
  switch (action.type) {
    case "page":
      return move(state, action.page, { reset: true });
    case "go":
      return move(state, action.path);
    case "tab": {
      const { view, key, tab } = parsePath(state.path);
      if (view !== "container" || tab === action.tab) return state;
      return move(state, `container/${key}/${action.tab}`, { focus: false, back: true });
    }
    case "back":
      return goBack(state);
    case "more":
      return { ...state, preview: false };
    case "search": {
      if (!action.value.trim()) return clearSearch({ ...state, search: action.value });
      const at = state.path !== "search" ? state.previous.indexOf("search") : -1;
      const previous = at === -1 ? state.previous : state.previous.slice(0, at);
      const back = state.path !== "search" && previous.length !== 0 && state.path.startsWith("detail/");
      return move({ ...state, search: action.value, previous }, "search", { focus: false, back });
    }
    case "openSearch":
      return { ...state, searchOpen: true };
    case "closeSearch": {
      const cleared = state.search || state.path === "search" ? clearSearch(state) : state;
      return { ...cleared, searchOpen: false };
    }
    case "approve": {
      if (state.path !== `detail/${action.id}` || !canApprove(action.id, state.approved)) return state;
      const item = invoice(action.id);
      const approved = new Set([...state.approved, action.id]);
      const caughtUp = byStatus("waiting", approved).length === 0;
      const message = `${item.name} approved. ${usd(item.flagged ?? 0)} moved to With carriers.${caughtUp ? " You are all caught up." : ""}`;
      return move({ ...state, approved }, "overview", { reset: true, message });
    }
    case "readDispute":
      return move({ ...state, previous: ["overview"] }, "detail/NH-1202", { back: true });
    case "reset":
      return move({ ...state, approved: new Set() }, openingRecord, { reset: true, preview: true, message: "Sample restored. Container TSTU3001009." });
  }
}

/** Disputes that still need the visitor's OK, soonest "Send by" date first. Both dates are in January. */
export function waitingByDue(approved: Approved): Invoice[] {
  return byStatus("waiting", approved).sort((a, b) => parseInt((a.due ?? "").slice(4), 10) - parseInt((b.due ?? "").slice(4), 10));
}

