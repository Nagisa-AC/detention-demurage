/** The example audit on /sample-result. Sample data: the same made-up invoices as the home page's sample portal. */
export type Finding = {
  id: string; from: string; container: string; reason: string; billed: string; flagged: string;
  /** The invoice's own arithmetic, then why we question it, then each part of the amount. */
  math: string; why: string; steps: readonly (readonly [string, string])[];
};

export const findings: readonly Finding[] = [
  {
    id: "NH-1202", from: "Norhaven Line", container: "TSTU3001009", reason: "Free time and duplicate charges", billed: "$1,500", flagged: "$1,000",
    math: "Dec 6–11 · 6 days × $250 = $1,500",
    why: "Free time ended Dec 7. NH-1201 already billed Dec 10 and 11. Only Dec 8 and 9 belong on this bill.",
    steps: [["Dec 6–7 · Free time", "2 × $250 = $500"], ["Dec 10–11 · Billed twice", "2 × $250 = $500"]],
  },
  {
    id: "ST-3924", from: "Stonebridge Line", container: "ORCU1273612", reason: "Five free days billed", billed: "$2,280", flagged: "$1,900",
    math: "Nov 26–Dec 1 · 6 days × $380 = $2,280",
    why: "The invoice says free time ended Nov 30. The first five days were free. Only Dec 1 should have been billed.",
    steps: [["Nov 26–30 · Free time", "5 × $380 = $1,900"]],
  },
  {
    id: "CB-2207", from: "Cobalt Line", container: "CBLU4410027", reason: "Invoice issued too late", billed: "$600", flagged: "$600",
    math: "Oct 29–Nov 1 · 4 days × $150 = $600",
    why: "The last charge was Nov 1. Cobalt Line billed on Dec 12, 41 days later. That exceeds the 30-day limit, so we’d dispute all four days.",
    steps: [["Oct 29–Nov 1 · Late bill", "4 × $150 = $600"]],
  },
  {
    id: "CB-3091", from: "Cobalt Line", container: "NBYU2209416", reason: "Total doesn’t match the rate", billed: "$3,000", flagged: "$600",
    math: "Dec 1–6 · 6 days × $400 = $2,400",
    why: "The daily charges add up to $2,400. The invoice total was $3,000.",
    steps: [["Dec 1–6 · Difference", "$3,000 − $2,400 = $600"]],
  },
];

export const clearInvoices = [
  { id: "NH-1201", from: "Norhaven Line", billed: "$500" },
  { id: "T-40912", from: "Newark terminal", billed: "$300" },
  { id: "AF-6188", from: "Ashford Line", billed: "$900" },
  { id: "AF-0195", from: "Ashford Line", billed: "$640" },
] as const;

/** Opens the finding a link such as #nh-1202 names. Anything else is left alone. */
export function openFinding(page: Document, hash: string): void {
  const target = hash.length > 1 ? page.getElementById(hash.slice(1)) : null;
  if (target instanceof HTMLDetailsElement) target.open = true;
}
