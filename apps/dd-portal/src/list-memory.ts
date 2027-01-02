"use client";

import { createContext, useContext, useEffect, useRef } from "react";

/**
 * Remembers a list's filters, page and typed text for Back. Someone filters a list, opens a record and
 * presses Back: the list is as they left it. The values live in sessionStorage, in this browser tab only.
 * They are never put in the page address and never sent to the server, so typed text cannot reach a log.
 *
 * A list is restored only when the reader came back to it. A fresh visit (a link, the menu, a reload)
 * starts clean and forgets what was saved.
 *
 * What is saved belongs to one signed-in session. It is stored with that session's value (list-session.ts,
 * a one-way hash that names nobody) and restored only when the page's value is the same. Signing out, an
 * expired session and a change of account clear it; if clearing did not happen, the values differ and
 * nothing is restored. With no session value, nothing is saved or restored.
 */

/** Every key a list saves under. */
export const LIST_KEYS = ["tm.invoices", "tm.containers"] as const;

/** The signed-in session's value, set by the frame. Null outside a session. */
export const ListSession = createContext<string | null>(null);

export type Saved = Readonly<Record<string, string | number>>;

/**
 * firstPage: this is still the page the document was loaded for. Then the browser says how it got here.
 * Otherwise the app moved between pages without a load, and only a Back or Forward (popstate) counts.
 */
export function shouldRestore(input: { firstPage: boolean; navigationType: string | undefined; popped: boolean }): boolean {
  return input.firstPage ? input.navigationType === "back_forward" : input.popped;
}

/** What was saved under a key, as plain values. Anything that is not a flat record of strings and numbers is nothing. */
export function parseSaved(raw: string | null): Saved | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const saved: Record<string, string | number> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && item.length <= 100) saved[key] = item;
      else if (typeof item === "number" && Number.isSafeInteger(item)) saved[key] = item;
      else return null;
    }
    return saved;
  } catch {
    return null;
  }
}

/** What a key holds for this session. Anything saved by another session, or in an older shape, is nothing. */
export function savedFor(raw: string | null, session: string | null): Saved | null {
  if (raw === null || session === null || session === "") return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const { session: owner, saved } = value as { session?: unknown; saved?: unknown };
    if (typeof owner !== "string" || owner !== session) return null;
    return parseSaved(JSON.stringify(saved ?? null));
  } catch {
    return null;
  }
}

/** Signed out, or on a sign-in page: forget every list. */
export function forgetLists(): void {
  const store = storage();
  if (store === null) return;
  for (const key of LIST_KEYS) {
    try {
      store.removeItem(key);
    } catch {
      // If this fails, the saved value still names another session and is never restored.
    }
  }
}

/** The frame calls this when it draws for a session: whatever another session saved is removed. */
export function keepOnly(session: string | null): void {
  const store = storage();
  if (store === null) return;
  for (const key of LIST_KEYS) {
    try {
      const raw = store.getItem(key);
      if (raw !== null && savedFor(raw, session) === null) store.removeItem(key);
    } catch {
      // As above: a value that could not be removed is still never restored for this session.
    }
  }
}

let popped = false;
let moved = false;

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    popped = true;
  });
}

/** The frame calls this after every change of page, once the new page has drawn. */
export function pageChanged(): void {
  moved = true;
  popped = false;
}

function cameBack(): boolean {
  const [entry] = performance.getEntriesByType("navigation");
  const navigationType = entry instanceof PerformanceNavigationTiming ? entry.type : undefined;
  return shouldRestore({ firstPage: !moved, navigationType, popped });
}

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    // Storage can be turned off. The list still works; it just starts clean after Back.
    return null;
  }
}

export function useListMemory(key: string, value: Saved, restore: (saved: Saved) => void): void {
  const apply = useRef(restore);
  apply.current = restore;
  const mounted = useRef(false);
  const session = useContext(ListSession);
  useEffect(() => {
    const store = storage();
    if (store === null) return;
    let raw: string | null = null;
    try {
      raw = store.getItem(key);
      // Read once, then decide. A fresh visit forgets; so does anything another session saved.
      if (!cameBack() || savedFor(raw, session) === null) store.removeItem(key);
    } catch {
      // Removing is best effort. Restoring below still needs this session's own value.
    }
    if (!cameBack()) return;
    const saved = savedFor(raw, session);
    if (saved !== null) apply.current(saved);
  }, [key, session]);
  const text = JSON.stringify(value);
  useEffect(() => {
    // The first pass is the list as it was sent; only a change made here is worth remembering.
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    if (session === null || session === "") return;
    try {
      storage()?.setItem(key, JSON.stringify({ session, saved: JSON.parse(text) as unknown }));
    } catch {
      // A full or blocked store is not an error the reader needs to see.
    }
  }, [key, text, session]);
}
