"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import styles from "./styles";

export type TabItem = {
  id: string;
  label: string;
  count?: number;
  panel: ReactNode;
};

export type TabsProps = {
  /** Names the tab list for screen readers. */
  label: string;
  items: readonly TabItem[];
  /** Uncontrolled start. Defaults to the first tab. */
  defaultSelected?: string;
  /** Controlled selection. Pass with onSelect. */
  selected?: string;
  onSelect?: (id: string) => void;
};

/**
 * ARIA tabs for switching panels inside one page. Arrow keys move between tabs and select them,
 * Home and End jump to the ends. Only the selected tab is in the Tab order. For links between
 * pages, use TabLinks.
 */
export function Tabs({ label, items, defaultSelected, selected, onSelect }: TabsProps) {
  const base = useId();
  const [own, setOwn] = useState(defaultSelected ?? items[0]?.id ?? "");
  const current = selected ?? own;
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  function choose(id: string, focus: boolean) {
    if (selected === undefined) setOwn(id);
    onSelect?.(id);
    if (focus) buttons.current.get(id)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = items.length - 1;
    const target =
      event.key === "ArrowRight" ? (index === last ? 0 : index + 1)
      : event.key === "ArrowLeft" ? (index === 0 ? last : index - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (target === null) return;
    event.preventDefault();
    const item = items[target];
    if (item !== undefined) choose(item.id, true);
  }

  return (
    <div className={styles.tabs}>
      <div className={styles.tabList} role="tablist" aria-label={label}>
        {items.map((item, index) => {
          const on = item.id === current;
          return (
            <button
              key={item.id}
              ref={(node) => {
                if (node === null) buttons.current.delete(item.id);
                else buttons.current.set(item.id, node);
              }}
              type="button"
              role="tab"
              id={`${base}-tab-${item.id}`}
              aria-selected={on}
              aria-controls={`${base}-panel-${item.id}`}
              tabIndex={on ? 0 : -1}
              className={styles.tab}
              onClick={() => choose(item.id, false)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {item.label}
              {item.count === undefined ? null : <span className={styles.tabCount}>{item.count}</span>}
            </button>
          );
        })}
      </div>
      {items.map((item) => (
        <div
          key={item.id}
          role="tabpanel"
          id={`${base}-panel-${item.id}`}
          aria-labelledby={`${base}-tab-${item.id}`}
          hidden={item.id !== current}
          tabIndex={0}
          className={styles.tabPanel}
        >
          {item.panel}
        </div>
      ))}
    </div>
  );
}
