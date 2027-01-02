/**
 * dispute-email-v4. Every word Tidemark writes in a dispute email is in this file, and nowhere else.
 * A placeholder is {{name}} and nothing else. Values come from reviewed invoice data, contract terms and
 * the finding's own figures; no explanation, note or model text is ever filled in.
 *
 * Any change to a string here needs a new version at the end of DISPUTE_TEMPLATE_VERSIONS. A test pins the
 * text to the version, so a change without one fails. Older versions stay in the list, in order, so an app
 * can tell a draft from an earlier template from one written by a newer app.
 */
export const DISPUTE_TEMPLATE_VERSIONS = ["dispute-email-v1", "dispute-email-v2", "dispute-email-v3", "dispute-email-v4"] as const;

/** The one template version this build writes with. */
export const DISPUTE_TEMPLATE_VERSION: string = DISPUTE_TEMPLATE_VERSIONS[DISPUTE_TEMPLATE_VERSIONS.length - 1] ?? "";

export const DISPUTE_TEMPLATES = {
  subject: "Invoice {{invoice_number}}{{bl}}: {{request}}",
  subject_bl: " (B/L {{bl}})",
  subject_review: "request for review",
  subject_information: "request for information and review",

  greeting: "Hello,",
  // Tidemark writes as the importer's authorized representative, never as the importer.
  sender:
    "Tidemark writes on behalf of {{customer}}, the billed party for this invoice, who has authorized us to handle this review. The authorization is attached.",
  opening: "We are writing about invoice {{invoice_number}}{{dated}}{{charges}}{{bl}}{{containers}}.{{total}}",
  opening_dated: " dated {{date}}",
  opening_charges: ", for {{charges}}",
  opening_bl_after_charges: " on bill of lading {{bl}}",
  opening_bl: ", bill of lading {{bl}}",
  opening_container: ", container {{containers}}",
  opening_containers: ", containers {{containers}}",
  opening_total: " The invoice total is {{total}}.",
  intro_one: "We reviewed the invoice and ask you to look at the following item.",
  intro_many: "We reviewed the invoice and ask you to look at the following items.",
  item: "{{number}}. {{heading}}\n{{text}}",

  list_two: "{{first}} and {{last}}",
  list_many: "{{head}} and {{last}}",
  day_one: "1 day",
  day_many: "{{count}} days",
  free_day_one: "1 free day",
  free_day_many: "{{count}} free days",
  range_one: "on {{date}}",
  range_many: "from {{from}} through {{to}}",
  span_one: "{{date}}",
  span_same_year: "{{from}} through {{to}}",
  charge_demurrage: "demurrage",
  charge_detention: "detention",
  bullet: "- {{text}}",

  r1_heading: "Information we could not locate",
  r1_heading_legible: "Information that is not legible",
  r1_absent: "We could not locate the following information on invoice {{invoice_number}}:\n{{list}}",
  r1_unreadable: "The following information is not legible on the copy of invoice {{invoice_number}} we received:\n{{list}}\nPlease provide a legible copy.",
  r1_ask: "Please review the invoice and let us know whether it can be corrected, reduced or withdrawn.",

  r2_heading: "Invoice date",
  r2_text:
    "Invoice {{invoice_number}} is dated {{invoice_date}}. The last charge date shown on the invoice is {{last_charge}}, {{gap}} earlier. Please review the timing of this invoice and consider waiving or adjusting the charges.",

  r3_heading: "Free time under the contract terms",
  r3_source_service_contract: "Service contract {{reference}}",
  r3_source_carrier_tariff: "Tariff {{reference}}",
  r3_source_nvocc_terms: "The terms {{reference}}",
  r3_section: ", section {{section}},",
  r3_provides: "{{source}}{{section}} provides {{free_days}} of {{charge}}.",
  r3_billed: "The invoice charges {{charge}} for container {{container}} for {{billed_days}}, {{span}}, for {{billed}}.",
  r3_counting_day1: "Counting {{availability}}, the container availability date, as the first day of free time, {{chargeable}}.",
  r3_counting_day0: "Counting free time from the day after {{availability}}, the container availability date, {{chargeable}}.",
  r3_chargeable_many: "{{count}} of those days are chargeable under the contract terms, for {{expected}}",
  r3_chargeable_one: "1 of those days is chargeable under the contract terms, for {{expected}}",
  r3_chargeable_none: "none of those days are chargeable under the contract terms",
  r3_ask: "Please review this difference.",

  // v4: free time read from the invoice itself (R3 with no contract terms). Only the carrier's own dates, charges and
  // rates are stated. These strings never mention a contract or a tariff, and never say one was checked.
  r3p_heading: "Charges during the free time shown on the invoice",
  r3p_window: "The invoice shows free time {{range}}.",
  r3p_window_days: "The invoice shows {{days}} of free time, {{range}}.",
  r3p_days_ending: "The invoice shows {{days}} of free time, ending {{end}}.",
  r3p_ending: "The invoice shows {{end}} as the last day of free time.",
  r3p_billed: "It charges {{charge}} for container {{container}} for {{billed_days}}, {{span}}, for {{billed}}.",
  r3p_free_one: "The charge for {{span}} ({{days}}) is within that free time",
  r3p_free_many: "The charges for {{spans}} ({{days}}) are within that free time",
  r3p_at_billed_one: "{{free}}: {{breakdown}}, for {{amount}}. Please review the charge for that day.",
  r3p_at_billed_many: "{{free}}: {{breakdown}}, for {{amount}}. Please review the charges for those days.",
  r3p_at_tiers:
    '{{free}}. The invoice shows these rates: "{{rates}}". Applying those rates from {{next}}, the day after free time ends, gives {{breakdown}}, a total of {{expected}}. Please review the difference.',
  r3p_rate: "{{days}} at {{rate}}",
  r3p_early:
    "The invoice also shows {{availability}} as the container availability date, after that free time starts. Please confirm the free time dates for this container.",
  r3p_before_one: "The invoice also charges {{span}} ({{days}}), before that free time starts. Please clarify the basis for that charge.",
  r3p_before_many: "The invoice also charges {{span}} ({{days}}), before that free time starts. Please clarify the basis for those charges.",
  r3p_day_zero:
    "The dates shown for free time span {{span_days}}, while the invoice shows {{days}} of free time. The invoice also charges the first of those dates, {{date}}. Please confirm whether that date is a free day.",
  // Whether the amount holds the charges asked about above. Left out when no amount is requested.
  r3p_out_before_one: "It is not part of the amount requested below.",
  r3p_out_before_many: "They are not part of the amount requested below.",
  r3p_out_day_zero: "That charge is not part of the amount requested below.",
  r3p_in_one: "That charge is part of the amount requested below only because of the overlapping dates in {{items}}.",
  r3p_in_many: "Those charges are part of the amount requested below only because of the overlapping dates in {{items}}.",
  r3p_in_some:
    "The amount requested below includes {{claimed}} only because of the overlapping dates in {{items}}, and does not include {{left}}.",

  r4_line_heading: "Charge amount does not match the days and rate",
  r4_line_text:
    "The invoice charges {{charge}} for container {{container}} {{range}}: {{span}} at {{rate}} per day, shown as {{amount}}. {{span}} at {{rate}} per day is {{product}}.",
  r4_line_days: "The dates span {{span}}; the invoice shows {{printed}}.",
  r4_line_ask: "Please review this charge.",
  r4_total_heading: "Invoice total does not match the charge lines",
  r4_total_text:
    "The charge lines on invoice {{invoice_number}} add up to {{sum}}, while the invoice total is {{total}}. Please review the invoice total.",

  r5_heading: "Charges for overlapping dates",
  r5_this: "This invoice charges {{charge}} for container {{container}} {{range}}.",
  r5_earlier: "Invoice {{number}}{{dated}} also charges {{charge}} for this container {{ranges}}.",
  r5_overlap: "The charges cover overlapping dates, {{overlap}} ({{days}}).",
  r5_ask_two: "Please clarify the basis for both charges.",
  r5_ask_many: "Please clarify the basis for these charges.",

  manual_heading_one: "Charge for review",
  manual_heading_many: "Charges for review",
  manual_line: "The invoice charges {{charge}} for container {{container}} {{range}}, for {{amount}}.",
  manual_ask_one: "Please review this charge.",
  manual_ask_many: "Please review these charges.",

  // v4: how the requested amount is made up. draft.ts (amountNote) says when it is written.
  amount_one: "The amount requested below is {{amount}}, for {{items}}.",
  amount_many: "The amount requested below is {{total}}: {{parts}}.",
  amount_part: "{{amount}} for {{items}}",
  amount_part_overlap: "{{amount}} that {{free_time}} still leaves as charged for the overlapping dates in {{items}}",
  amount_covered_one: "{{items}} covers the same charges and adds nothing to it.",
  amount_covered_many: "{{items}} cover the same charges and add nothing to it.",
  amount_once: "Each day is counted once.",
  item_one: "item {{number}}",
  item_many: "items {{numbers}}",
  item_one_first: "Item {{number}}",
  item_many_first: "Items {{numbers}}",

  closing_amount:
    "We request a review and adjustment of {{amount}} on this invoice. Please send a corrected invoice or a credit note, or let us know if you need more information.",
  closing_review_one:
    "We request a review of the item above. Please send a corrected invoice or a credit note, or let us know if you need more information.",
  closing_review_many:
    "We request a review of the items above. Please send a corrected invoice or a credit note, or let us know if you need more information.",
  closing_information_one:
    "We request a review of the item above. Please send the missing information, a corrected invoice or a credit note, or let us know if you need more information.",
  closing_information_many:
    "We request a review of the items above. Please send the missing information, a corrected invoice or a credit note, or let us know if you need more information.",
  thanks: "Thank you,",

  // v2: used only when a package is made (D3a-2/D3a-3), never in a draft. The reference ties a carrier's reply
  // to the logical submission; a resend carries the same reference.
  footer_reference: "Tidemark ref: {{reference}}",
  subject_resent: "Resent: {{subject}}",
  // v3: package only, like the footer. It follows the draft's closing "Thank you," line; the footer comes after it.
  // The database writes it (dispute_signature_text) from values frozen in the package; a test compares the two.
  signature: "{{signer_name}}\n{{firm_name}}\n{{address}}\nOn behalf of {{customer}}",
} as const;

/**
 * The paragraph a late request adds (docs/d3-dispute-sending.md 3.6). It goes into a package only, never a draft, after
 * the opening and before the intro, so it has its own version: a change here makes no draft or open package out of date.
 * The database writes it (dispute_late_text); a test compares the two. Facts only, like every other template.
 */
export const LATE_REQUEST_VERSION = "late-request-v1";
export const LATE_REQUEST_TEXT = {
  invoice:
    "Your time frame for disputing this invoice has passed. Based on the time frame printed on the invoice, the last day was {{last_day}}. We ask you to review the charges anyway.",
  other: "Your time frame for disputing this invoice has passed. The last day was {{last_day}}. We ask you to review the charges anyway.",
} as const;

export type DisputeTemplateName = keyof typeof DISPUTE_TEMPLATES;

/**
 * How each invoice element is named to a carrier. No citation and no internal label. The two statements use
 * the owner's exact wording.
 */
export const DISPUTE_ELEMENT_PHRASES: Record<string, string> = {
  bl_number: "The bill of lading number.",
  container_number: "The container number.",
  port_of_discharge: "The port of discharge.",
  billed_party_basis: "The basis for billing the billed party for these charges.",
  invoice_date: "The invoice date.",
  invoice_due_date: "The invoice due date.",
  free_time_days: "The allowed free time in days.",
  free_time_start: "The start date of free time.",
  free_time_end: "The end date of free time.",
  container_availability_date: "The container availability date.",
  earliest_return_date: "The earliest return date.",
  charged_dates: "The specific dates the charges cover.",
  total_due: "The total amount due.",
  applicable_rule: "The tariff, service contract or other rule the charges are based on.",
  rates: "The rate or rates that apply.",
  dispute_contact: "A contact for questions or disputes about this invoice.",
  dispute_info_link: "A web address with information on how to request a review of the charges.",
  dispute_timeframes: "The time frame for requesting a review of the charges.",
  cert_rules_compliance: "A statement confirming that the charges comply with applicable demurrage and detention regulations.",
  cert_no_contribution: "A statement confirming that your company's performance did not cause or contribute to the charges.",
};

export class DisputeTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DisputeTemplateError";
  }
}

const PLACEHOLDER = /\{\{([a-z_0-9]+)\}\}/g;

/**
 * Fills one template in a single pass. Every placeholder needs a value and every value needs a placeholder,
 * so a template and its caller can't drift apart. A value is never scanned again, so reviewed text that
 * happens to hold braces is not treated as a placeholder (the database refuses such a draft).
 */
export function fillTemplate(name: DisputeTemplateName, values: Readonly<Record<string, string>> = {}): string {
  const template: string = DISPUTE_TEMPLATES[name];
  const used = new Set<string>();
  const filled = template.replace(PLACEHOLDER, (_match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new DisputeTemplateError(`Template ${name} has no value for ${key}.`);
    used.add(key);
    return value;
  });
  for (const key of Object.keys(values)) {
    if (!used.has(key)) throw new DisputeTemplateError(`Template ${name} does not use ${key}.`);
  }
  return filled;
}

export const DISPUTE_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
