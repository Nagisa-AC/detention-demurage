/**
 * Every feature the public site describes that is not built yet.
 *
 * An off feature is still shown, inside a block marked with its id (`data-feature`, see `scope` in
 * src/chrome.tsx) that carries a "Coming soon" badge. A production build fails if an off feature looks
 * available: a block without the badge, a buy or sign-up action inside it, a link or form that goes to its
 * placeholder, or its name outside a badged block. The check reads the built pages (check-release.mjs,
 * rules in src/release.ts).
 *
 * To switch a feature on, change its `on` to `true`. The badges go away and its links and actions use `live`.
 *
 * `forwardingInbox` and `fmcComplaints` are services, not pages. Off, the site leaves their sentences out
 * instead of badging them, and the check fails if one is still there.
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
  /** Text that names the feature. While it is off, this text may only appear inside a badged block. */
  mentions: readonly RegExp[];
  /** Exact sentences that may stay while the feature is off, each on one page only. */
  allowed?: readonly { route: string; text: string }[];
  /**
   * Site pages a badged block may link to while the feature is off, to read more. BOOK_CALL_URL (early
   * access) is always allowed. Any other link, form or button inside the block fails production.
   */
  readMore: readonly string[];
};

/**
 * Who may receive a customer's invoices, on /invoice-handling. It stays even while `fmcComplaints` is off: it
 * says who we would share with, and does not offer the service.
 */
export const fmcSharing =
  "We share them with the carrier when we dispute a charge for a customer, and with the Federal Maritime Commission (FMC) when we file a complaint for a customer.";

export const features = {
  sampleAudit: {
    feature: "Free sample audit upload",
    where: "/sample-audit: its badges, its first sentence and its button; every Free sample audit button and menu link",
    placeholder: "text only",
    // A path on the customer portal, which hosts the upload page: PORTAL_URL + this. See sampleAuditHref.
    live: "/sample-audit",
    // The portal page is built (E2). This stays off until staff can process a submission (E3, or a tested
    // manual procedure). Off, the site's own /sample-audit page shows the offer with a Coming soon badge.
    on: false,
    mentions: [],
    readMore: [],
  },
  checkBeforePay: {
    feature: "Check before pay",
    where: "/ (Check before pay row); /pricing (Recover list, example box and questions)",
    placeholder: "text only",
    live: null,
    // Live as a manual service: the customer uploads through the portal, staff reply within 2 business days.
    on: true,
    mentions: [/check before pay/i, /checked before you pay/i],
    readMore: [],
  },
  protect: {
    feature: "Protect",
    where: "Main nav and Menu; / (Protect row); /pricing (Protect card); /protect",
    placeholder: "text only",
    live: null,
    on: false,
    mentions: [/\bProtect\b/],
    readMore: ["/protect"],
  },
  forwardingInbox: {
    feature: "Forwarding inbox",
    where: "/how-it-works (step 1: email the invoice to audits@tidemarkaudit.com)",
    placeholder: "text only",
    live: null,
    // On as a manual service: staff read the audits@ mailbox and upload each invoice by hand. Nothing
    // about it is automatic, so the site must not say that it is.
    on: true,
    mentions: [
      /forward (them|invoices|new invoices) by email/i,
      /forwarding inbox/i,
      // Any invitation to email invoices. "If you email us an invoice, it also stays in our Google mailbox" is not one.
      /\b(e-?mail|send|forward)\b[^.]{0,60}\baudits@/i,
      /\be-?mail (it|them|(the |your |new |past )?(invoices?|pdfs?)) to\b/i,
      /\be-?mail us (it|them|your|the|new|past)\b/i,
    ],
    readMore: [],
  },
  fmcComplaints: {
    feature: "FMC complaints",
    where: "/how-it-works (step 4, the carrier says no); /pricing (Recover list and What does Recover include?)",
    placeholder: "text only",
    live: null,
    // The FMC wording is intentional: staff file a charge complaint when a carrier refuses.
    on: true,
    // Any claim that we file one. The legal facts on /the-rules do not match, so they stay either way.
    mentions: [/\bFMC (charge )?complaints?\b/i, /\bfil(e|es|ed|ing)\b[^.]{0,40}\bcomplaints?\b/i, /\bcomplaints? (with|to) the (FMC|Federal Maritime Commission)\b/i],
    allowed: [{ route: "/invoice-handling", text: fmcSharing }],
    readMore: [],
  },
} satisfies Record<string, Feature>;

export type FeatureId = keyof typeof features;

/** The href or form action for a feature: `live` once on, the placeholder until then. */
export function featureHref(id: FeatureId): string {
  const entry: Feature = features[id];
  return entry.on && entry.live !== null ? entry.live : entry.placeholder;
}

/**
 * Where every "Free sample audit" button goes. Once the feature is on: the upload page on the portal.
 * Until then: this site's own /sample-audit page, which shows the offer and a Coming soon badge.
 */
export function sampleAuditHref(portalUrl: string): string {
  const entry: Feature = features.sampleAudit;
  return entry.on && entry.live !== null ? `${portalUrl.replace(/\/+$/, "")}${entry.live}` : "/sample-audit";
}

/**
 * Legal-sounding pages. A production build fails while any is not marked reviewed. The owner sets
 * `reviewed: true` after reviewing the page.
 */
export type LegalPage = { path: string; status: string; reviewed: boolean };

export const legalPages: Record<"privacy" | "theRules", LegalPage> = {
  privacy: { path: "/privacy", status: "Last updated December 2026", reviewed: true },
  theRules: { path: "/the-rules", status: "Last updated December 2026", reviewed: true },
};
