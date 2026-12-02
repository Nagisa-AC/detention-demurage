import type { AnchorHTMLAttributes, ComponentType, MouseEventHandler, TouchEventHandler } from "react";

/**
 * React's anchor types allow an explicit undefined on these handlers. next/link declares them
 * without it, which exactOptionalPropertyTypes treats as a different type, so they are restated.
 */
type Handlers = "onClick" | "onMouseEnter" | "onTouchStart";

export type LinkComponentProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, Handlers | "href"> & {
  href: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  onMouseEnter?: MouseEventHandler<HTMLAnchorElement>;
  onTouchStart?: TouchEventHandler<HTMLAnchorElement>;
};

/**
 * A component that renders a link, such as `next/link`. The kit passes it every anchor prop,
 * including href, className, and aria-current.
 */
export type LinkComponent = ComponentType<LinkComponentProps>;
