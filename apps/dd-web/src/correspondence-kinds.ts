import type { CorrespondenceKind } from "./dispute-packages";

/** What staff read for each kind of email that came back. */
export const CORRESPONDENCE_KINDS: Readonly<Record<CorrespondenceKind, string>> = {
  carrier_reply: "Carrier's reply",
  bounce: "Bounce",
  delivery_delay: "Delivery delayed",
  documents_requested: "Carrier asks for documents",
  auto_reply: "Automatic reply",
  other: "Other email",
};
