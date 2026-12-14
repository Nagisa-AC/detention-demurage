"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import styles from "./styles";

/**
 * The Header's narrow-screen menu. Below 760px the nav and the user area fold behind a Menu button
 * (aria-expanded, aria-controls). Escape closes it and puts focus back on the button. Wider screens
 * never see the button, and the folded items lay out in the header as before. `label` replaces the
 * button's text "Menu", for example with the current page.
 */
export function HeaderMenu({ label, children }: { label?: ReactNode; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  // A tap or click outside the open menu closes it.
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent): void {
      const target = event.target as Node | null;
      if (target === null || panel.current?.contains(target) === true || button.current?.contains(target) === true) return;
      setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    setOpen(false);
    button.current?.focus();
  }

  return (
    <div className={styles.headerMenu} data-open={open ? "true" : "false"} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className={styles.headerMenuButton}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((was) => !was)}
      >
        <span className={styles.headerMenuIcon} aria-hidden="true" />
        {label ?? "Menu"}
      </button>
      <div
        ref={panel}
        id={id}
        className={styles.headerMenuPanel}
        // A link in the open menu closes it, so a client-side page change doesn't leave it open.
        onClick={(event) => {
          if (open && event.target instanceof Element && event.target.closest("a") !== null) setOpen(false);
        }}
      >
        {children}
      </div>
    </div>
  );
}
