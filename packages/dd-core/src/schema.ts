import { z } from "zod";
import { RULE_SET_IDS } from "./rules/ruleSet.js";
import { ELEMENT_KEYS, type ElementKey } from "./elements.js";

export { ELEMENT_KEYS, type ElementKey };

export const elementKeySchema = z.enum(ELEMENT_KEYS);

const money = z.string().regex(/^\d+\.\d{2}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const unit = z.number().min(0).max(1);

export const regionSchema = z.strictObject({
  x: unit,
  y: unit,
  w: unit,
  h: unit,
});

export type Region = z.infer<typeof regionSchema>;

/** What the model read. Strings as printed. No presence state. */
export const printedElementSchema = z.strictObject({
  text: z.string(),
  page: z.int().positive(),
  region: regionSchema.exactOptional(),
});

export type PrintedElement = z.infer<typeof printedElementSchema>;

/** One fragment of a charge row as printed on a single page. A split tail may be only an amount. */
export const printedChargeLineSchema = z.strictObject({
  page: z.int().positive(),
  container: z.string().exactOptional(),
  charge: z.string().exactOptional(),
  charged_from: z.string().exactOptional(),
  charged_to: z.string().exactOptional(),
  days: z.string().exactOptional(),
  rate: z.string().exactOptional(),
  amount: z.string().exactOptional(),
});

export type PrintedChargeLine = z.infer<typeof printedChargeLineSchema>;

/** One model call. Elements and charge lines on this page only. */
export const pageExtractionSchema = z
  .strictObject({
    page: z.int().positive(),
    invoice_number: z.string().exactOptional(),
    billing_party: z.string().exactOptional(),
    billed_party: z.string().exactOptional(),
    currency: currency.exactOptional(),
    elements: z.partialRecord(elementKeySchema, printedElementSchema),
    charge_lines: z.array(printedChargeLineSchema),
  })
  .superRefine((extraction, ctx) => {
    for (const [key, element] of Object.entries(extraction.elements)) {
      if (element !== undefined && element.page !== extraction.page) {
        ctx.addIssue({
          code: "custom",
          message: "Element is from another page.",
          path: ["elements", key, "page"],
        });
      }
    }
    extraction.charge_lines.forEach((line, index) => {
      if (line.page !== extraction.page) {
        ctx.addIssue({
          code: "custom",
          message: "Charge line is from another page.",
          path: ["charge_lines", index, "page"],
        });
      }
    });
  });

export type PageExtraction = z.infer<typeof pageExtractionSchema>;

/** The model's output: one extraction per page. Stitching into one invoice is M1.10. */
export const invoiceExtractionSchema = z.array(pageExtractionSchema);

export type InvoiceExtraction = z.infer<typeof invoiceExtractionSchema>;

const elementStateSchema = z.enum([
  "present",
  "unreadable",
  "suggested_absent",
  "not_applicable",
]);

export const elementValueSchema = z
  .strictObject({
    state: elementStateSchema,
    text: z.string().exactOptional(),
    value: z.string().exactOptional(),
    page: z.int().positive().nullable(),
    region: regionSchema.exactOptional(),
    decided_by: z.string().min(1).exactOptional(),
    decided_at: z.string().min(1).exactOptional(),
  })
  .superRefine((element, ctx) => {
    const seen = element.state === "present" || element.state === "unreadable";
    if (seen && element.page === null) {
      ctx.addIssue({ code: "custom", message: "A seen element has a page.", path: ["page"] });
    }
    if (!seen && element.page !== null) {
      ctx.addIssue({ code: "custom", message: "An unseen element has no page.", path: ["page"] });
    }
    if (element.state === "present" && element.text === undefined) {
      ctx.addIssue({ code: "custom", message: "A present element has text.", path: ["text"] });
    }
  });

export type ElementValue = z.infer<typeof elementValueSchema>;

const elementRecordShape = Object.fromEntries(
  ELEMENT_KEYS.map((key) => [key, elementValueSchema]),
) as Record<ElementKey, typeof elementValueSchema>;

export const elementRecordSchema = z.strictObject(elementRecordShape);

export type ElementRecord = z.infer<typeof elementRecordSchema>;

/**
 * Normalized charge line. `id` is assigned at stitch and is never printed.
 * Dates are ISO. `days` is an integer. Money is a two-decimal string.
 */
export const chargeLineSchema = z.strictObject({
  id: z.string().min(1),
  container: z.string().min(1),
  charge: z.enum(["demurrage", "detention"]),
  charged_from: z.iso.date(),
  charged_to: z.iso.date(),
  days: z.int().nonnegative(),
  rate: money,
  amount: money,
});

export type ChargeLine = z.infer<typeof chargeLineSchema>;

const evidenceFieldSchema = z.union([
  elementKeySchema,
  z.enum(["id", "container", "charge", "charged_from", "charged_to", "days", "rate", "amount"]),
]);

const dayAmountSchema = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: money,
  /** R5 only: an earlier invoice that already billed this day. The database checks that it did. */
  earlier_invoice_id: z.string().min(1).exactOptional(),
});

export type DayAmount = z.infer<typeof dayAmountSchema>;

/** Finding.day_amounts as stored. Null when it is missing or not in its own shape, which counts as no record. */
export function dayAmountsFromStore(value: unknown): DayAmount[] | null {
  const parsed = z.array(dayAmountSchema).safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const findingSchema = z.strictObject({
  rule: z.enum(["R1", "R2", "R3", "R4", "R5", "manual"]),
  rule_version: z.int().positive(),
  /** Set when the finding is stored. Absent on a finding that has not been stamped with its set. */
  rule_set: z.enum(RULE_SET_IDS).exactOptional(),
  ground: z.enum([
    "missing_information",
    "late_invoice",
    "billing_error",
    "duplicate_charge",
    "unreasonable_charge",
  ]),
  citations: z.array(z.string().min(1)).min(1),
  invoice_id: z.string().min(1),
  line_ids: z.array(z.string().min(1)),
  expected: z.string(),
  actual: z.string(),
  disputable_amount: money,
  currency,
  evidence: z
    .array(
      z.strictObject({
        page: z.int().positive().nullable(),
        field: evidenceFieldSchema,
      }),
    )
    .min(1),
  explain: z.string().min(1),
  convention: z.enum(["day0", "day1"]).exactOptional(),
  /**
   * R3: every billed day with the amount still owed for it (0.00 inside free time).
   * R5: every overlapping day with the rate billed for it and the earlier invoice that billed it. Absent on the other rules and on older findings.
   */
  day_amounts: z.array(dayAmountSchema).exactOptional(),
});

export type Finding = z.infer<typeof findingSchema>;

const placementSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("row"), page: z.int().positive() }),
  z.strictObject({
    kind: z.literal("split"),
    head_page: z.int().positive(),
    tail_page: z.int().positive(),
  }),
]);

const textPageSchema = z.strictObject({
  text: z.string().min(1),
  page: z.int().positive(),
});

const stitchedElementSchema = z.strictObject({
  text: z.string().min(1),
  page: z.int().positive(),
  region: regionSchema.exactOptional(),
});

export const elementConflictSchema = z.strictObject({
  key: elementKeySchema,
  values: z.array(textPageSchema).min(2),
});

export type ElementConflict = z.infer<typeof elementConflictSchema>;

export const headerConflictSchema = z.strictObject({
  field: z.enum(["invoice_number", "billing_party", "billed_party", "currency"]),
  values: z.array(textPageSchema).min(2),
});

export type HeaderConflict = z.infer<typeof headerConflictSchema>;

const pagedTextSchema = textPageSchema;

export const stitchedChargeLineSchema = z.strictObject({
  id: z.string().min(1),
  container: pagedTextSchema,
  charge: pagedTextSchema.exactOptional(),
  charged_from: pagedTextSchema.exactOptional(),
  charged_to: pagedTextSchema.exactOptional(),
  days: pagedTextSchema.exactOptional(),
  rate: pagedTextSchema.exactOptional(),
  amount: pagedTextSchema,
  placement: placementSchema,
});

export type StitchedChargeLine = z.infer<typeof stitchedChargeLineSchema>;

const unresolvedFields = {
  occurrence_id: z.string().min(1).exactOptional(),
  suggested_with: z.string().min(1).exactOptional(),
  container: z.string().min(1).exactOptional(),
  charge: z.string().min(1).exactOptional(),
  charged_from: z.string().min(1).exactOptional(),
  charged_to: z.string().min(1).exactOptional(),
  days: z.string().min(1).exactOptional(),
  rate: z.string().min(1).exactOptional(),
  amount: z.string().min(1).exactOptional(),
};

export const unresolvedFragmentSchema = z
  .strictObject({
    kind: z.enum(["open_head", "orphan_tail"]),
    page: z.int().positive(),
    ...unresolvedFields,
  })
  .superRefine((fragment, ctx) => {
    if (fragment.kind === "open_head") {
      if (fragment.container === undefined) {
        ctx.addIssue({ code: "custom", message: "An open head has a container.", path: ["container"] });
      }
      if (fragment.amount !== undefined) {
        ctx.addIssue({ code: "custom", message: "An open head has no amount.", path: ["amount"] });
      }
    }
    if (fragment.kind === "orphan_tail" && fragment.container !== undefined) {
      ctx.addIssue({ code: "custom", message: "An orphan tail has no container.", path: ["container"] });
    }
  });

export type UnresolvedFragment = z.infer<typeof unresolvedFragmentSchema>;

/** One invoice after stitching. Charge lines are still printed text. Parsing is later. */
export const stitchedInvoiceSchema = z.strictObject({
  invoice_number: textPageSchema.exactOptional(),
  billing_party: textPageSchema.exactOptional(),
  billed_party: textPageSchema.exactOptional(),
  currency: textPageSchema.exactOptional(),
  elements: z.partialRecord(elementKeySchema, stitchedElementSchema),
  conflicts: z.array(elementConflictSchema),
  header_conflicts: z.array(headerConflictSchema),
  charge_lines: z.array(stitchedChargeLineSchema),
  unresolved: z.array(unresolvedFragmentSchema),
});

export type StitchedInvoice = z.infer<typeof stitchedInvoiceSchema>;

const fixtureChargeLineSchema = z.strictObject({
  container: z.string(),
  charge: z.string(),
  charged_from: z.string(),
  charged_to: z.string(),
  days: z.string(),
  rate: z.string(),
  amount: z.string(),
  placement: placementSchema,
});

const fixtureFindingSchema = z.discriminatedUnion("rule", [
  z.strictObject({
    rule: z.literal("R2"),
    ground: z.literal("late_invoice"),
    citation: z.string().min(1),
    disputable_amount: money,
    currency,
  }),
  z.strictObject({
    rule: z.literal("R4"),
    ground: z.literal("billing_error"),
    part: z.enum(["line", "total"]),
    disputable_amount: money,
    currency,
  }),
  z.strictObject({
    rule: z.literal("R5"),
    ground: z.literal("duplicate_charge"),
    overlapping_days: z.int().positive(),
    disputable_amount: money,
    currency,
  }),
]);

const conventionSideSchema = z.strictObject({
  chargeable_days: z.int().nonnegative(),
  expected_amount: money,
  finding: z.strictObject({
    rule: z.literal("R3"),
    ground: z.literal("billing_error"),
    disputable_amount: money,
    currency,
  }),
});

export const fixtureTruthSchema = z.strictObject({
  id: z.string().min(1),
  invoice_number: z.string().min(1),
  pages: z.int().positive(),
  movement: z.literal("import"),
  currency,
  billing_party: z.string().min(1),
  billed_party: z.string().min(1),
  reissue_of: z.string().nullable(),
  elements: elementRecordSchema,
  charge_lines: z.array(fixtureChargeLineSchema).min(1),
  total_due: money,
  expected_findings: z.array(fixtureFindingSchema),
  convention_sensitive: z.literal(true).exactOptional(),
  by_convention: z
    .strictObject({
      day1: conventionSideSchema,
      day0: conventionSideSchema,
    })
    .exactOptional(),
  review_cases: z
    .strictObject({
      before_review: z.strictObject({
        rule: z.literal("R1"),
        outcome: z.literal("not_evaluable"),
      }),
      after_review: z.strictObject({
        confirmed_absent: z.array(elementKeySchema).min(1),
        finding: z.strictObject({
          rule: z.literal("R1"),
          ground: z.literal("missing_information"),
          citations: z.array(z.string().min(1)).min(1),
          disputable_amount: money,
          currency,
        }),
      }),
    })
    .exactOptional(),
});

export type FixtureTruth = z.infer<typeof fixtureTruthSchema>;
