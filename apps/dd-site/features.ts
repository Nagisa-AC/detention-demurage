/**
 * Every placeholder on the public site. The site describes features that are not built yet; each one is
 * drawn as designed, but its link or form action is a placeholder until the feature ships.
 *
 * To switch a feature on, change its `on` to `true`. Its links and actions then use `live`.
 * A production build fails while any entry below is off (see src/config.ts, `releaseProblems`).
 */
export type Feature = {
  /** What the feature is. */
  feature: string;
  /** Where the site shows it. */
  where: string;
  /** The link or form action used while the feature is off. */
  placeholder: string;
  /** The link or form action it gets once on. `null` when the site only describes it in text. */
  live: string | null;
  on: boolean;
};

export const features = {
  sampleAudit: {
    feature: "Free sample audit upload",
    where: "/sample-audit: the upload form and its Send button",
    placeholder: "/sample-result",
    live: "/api/sample-audit",
    on: false,
  },
  sampleResult: {
    feature: "Sample audit result",
    where: "/sample-result: drawn sample content (Harbor Home Goods)",
    placeholder: "Static sample content as drawn",
    live: null,
    on: false,
  },
  checkBeforePay: {
    feature: "Check before pay",
    where: "/ (Check before pay column); /pricing (Recover list)",
    placeholder: "text only",
    live: null,
    on: false,
  },
  protect: {
    feature: "Protect",
    where: "/ (Protect column); /pricing (Protect card)",
    placeholder: "text only",
    live: null,
    on: false,
  },
  forwardingInbox: {
    feature: "Forwarding inbox",
    where: "/how-it-works (step 01: forward them by email); / (Check before pay column)",
    placeholder: "text only",
    live: null,
    on: false,
  },
  fmcComplaints: {
    feature: "FMC complaints",
    where: "/how-it-works (step 04); /pricing (Recover list)",
    placeholder: "text only",
    live: null,
    on: false,
  },
  bookingCalendar: {
    feature: "In-page booking calendar",
    where: "/book-a-call: the calendar, times and Confirm button",
    placeholder: "Confirm opens BOOK_CALL_URL; the days and times are not interactive until a booking embed replaces them",
    live: null,
    on: false,
  },
  founderPhoto: {
    feature: "Founder photo",
    where: "/about: the drawn photo block",
    placeholder: "Drawn gradient with its caption",
    live: "/founder.jpg",
    on: false,
  },
} satisfies Record<string, Feature>;

export type FeatureId = keyof typeof features;

/** The href or form action for a feature: `live` once on, the placeholder until then. */
export function featureHref(id: FeatureId): string {
  const entry: Feature = features[id];
  return entry.on && entry.live !== null ? entry.live : entry.placeholder;
}

/**
 * Legal-sounding pages: "Draft, pending attorney review". A production build fails while any is listed
 * as not reviewed. Set `reviewed: true` after the attorney signs off.
 */
export type LegalPage = { path: string; status: string; reviewed: boolean };

export const legalPages: Record<"privacy" | "theRules", LegalPage> = {
  privacy: { path: "/privacy", status: "Draft, pending attorney review", reviewed: false },
  theRules: { path: "/the-rules", status: "Draft, pending attorney review", reviewed: false },
};
