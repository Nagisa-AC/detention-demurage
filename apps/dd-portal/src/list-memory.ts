"use client";

import { useEffect, useRef } from "react";

/**
 * Remembers a list's filters, page and typed text for Back. Someone filters a list, opens a record and
 * presses Back: the list is as they left it. The values live in sessionStorage, in this browser tab only.
 * They are never put in the page address and never sent to the server, so typed text cannot reach a log.
 *
 * A list is restored only when the reader came back to it. A fresh visit (a link, the menu, a reload)
 * starts clean and forgets what was saved.
 */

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
  useEffect(() => {
    const store = storage();
    if (store === null) return;
    if (!cameBack()) {
      store.removeItem(key);
      return;
    }
    const saved = parseSaved(store.getItem(key));
    if (saved !== null) apply.current(saved);
  }, [key]);
  const text = JSON.stringify(value);
  useEffect(() => {
    // The first pass is the list as it was sent; only a change made here is worth remembering.
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    try {
      storage()?.setItem(key, text);
    } catch {
      // A full or blocked store is not an error the reader needs to see.
    }
  }, [key, text]);
}
