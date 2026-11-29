import { ELEMENTS, ELEMENT_KEYS, type Applicability, type ElementKey } from "../elements.js";

export type ListedElement = {
  key: ElementKey;
  citation: string;
  applicability: Applicability;
};

/**
 * 46 U.S.C. 41104(d)(2)(A)–(M), as added by Public Law 117-146 § 7 (June 16, 2022).
 * (A) and (B) apply to imports and exports. (D) is exports only.
 * The Part 541 catalog keeps its own applicability; this list does not reuse those tags.
 */
export const OSRA_2022_ELEMENTS: readonly ListedElement[] = [
  { key: "container_availability_date", citation: "46 U.S.C. 41104(d)(2)(A)", applicability: "both" },
  { key: "port_of_discharge", citation: "46 U.S.C. 41104(d)(2)(B)", applicability: "both" },
  { key: "container_number", citation: "46 U.S.C. 41104(d)(2)(C)", applicability: "both" },
  { key: "earliest_return_date", citation: "46 U.S.C. 41104(d)(2)(D)", applicability: "export" },
  { key: "free_time_days", citation: "46 U.S.C. 41104(d)(2)(E)", applicability: "both" },
  { key: "free_time_start", citation: "46 U.S.C. 41104(d)(2)(F)", applicability: "both" },
  { key: "free_time_end", citation: "46 U.S.C. 41104(d)(2)(G)", applicability: "both" },
  { key: "applicable_rule", citation: "46 U.S.C. 41104(d)(2)(H)", applicability: "both" },
  { key: "rates", citation: "46 U.S.C. 41104(d)(2)(I)", applicability: "both" },
  { key: "total_due", citation: "46 U.S.C. 41104(d)(2)(J)", applicability: "both" },
  { key: "dispute_contact", citation: "46 U.S.C. 41104(d)(2)(K)", applicability: "both" },
  { key: "cert_rules_compliance", citation: "46 U.S.C. 41104(d)(2)(L)", applicability: "both" },
  { key: "cert_no_contribution", citation: "46 U.S.C. 41104(d)(2)(M)", applicability: "both" },
];

/** 46 CFR 541.6, in the catalog order. Applicability stays on the element entry. */
export function part541Elements(): ListedElement[] {
  return ELEMENT_KEYS.map((key) => ({
    key,
    citation: ELEMENTS[key].citation,
    applicability: ELEMENTS[key].applicability,
  }));
}
