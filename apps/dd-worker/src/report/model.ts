import { addDays, placeholderAddressesIn } from "dd-core";
import type { SampleSummary } from "dd-core/sample-summary";
import { formatMoney, minusAmount, ruleLabel, sumAmounts } from "./format.js";
import { ReportJobError } from "./reasons.js";
import {
  REPORT_SERIES,
  amberNote,
  AMOUNT_LABEL,
  approvalParagraph,
  attentionLine,
  billedNote,
  cardCopy,
  carrierPhrase,
  containSentence,
  citationFootnote,
  conventionNote,
  dateSpan,
  doNotPursueTag,
  enclosureLine,
  exhibitIntro,
  FEE_UNIT,
  findingResult,
  findingsNote,
  findingsTotalLabel,
  balanceLabels,
  unresolvedCharge,
  largestManual,
  largestNote,
  largestParagraph,
  largestR1,
  largestR2,
  largestR3,
  largestR3AndR5,
  largestR4,
  largestR5,
  limitationsParagraph,
  mathErrors,
  methodParagraph,
  missingFileCaption,
  nextSteps,
  noAmountTag,
  noConfirmedAmountSentence,
  noFindingsParagraph,
  noFindingsTag,
  OLD_INVOICE_DAYS,
  oldInvoiceNotice,
  rulesUsed,
  termsParagraph,
  unconfirmedTag,
  heldText,
  heldTitle,
  overlapInvoices,
  emptyFindingsText,
  notCheckedReason,
  notCheckedText,
  printedBasisNote,
  otherwiseMany,
  otherwiseOne,
  otherwisePart,
  reLine,
  reviewedParagraph,
  SAMPLE_AMOUNT_LABEL,
  sampleCloseParagraph,
  sampleNoChargesCloseParagraph,
  sampleEnclosureLine,
  sampleLimitationsParagraph,
  sampleNextSteps,
  sampleNoAmountTag,
  sampleNotice,
  scopeNote,
  summarySub,
  supersededTag,
  CHECKS,
  type CardCopy,
  type CheckRule,
  type Needle,
  type RateBand,
  type ReportFindingInput,
  type ReportLine,
} from "./wording.js";

export type Money = { currency: string; amount: string };

export type ReportInvoiceAmount = {
  number: string;
  disputable: string;
  currency: string;
  doNotPursue: boolean;
  supersededBy: string;
  /** Why no amount could be proven for this invoice, one sentence per reason. Absent or empty when nothing holds it. */
  held?: readonly string[];
};

export type ReportFindingSource = ReportFindingInput & {
  invoiceNumber: string;
  /** Set when R3 priced from a stored contract version. */
  contractVersionId?: string | null;
  /** Null on a finding stored before time limits. */
  timeLimit?: string | null;
};

function policyFindings(convention: ConventionSource, policy: string | null | undefined): ConventionSource {
  if (policy === undefined || policy === null || policy === "") return convention;
  return {
    ...convention,
    findings: convention.findings.filter((finding) => finding.timeLimit === "open" || finding.timeLimit === "contract"),
  };
}

export type ConventionSource = {
  total: readonly Money[];
  invoices: readonly ReportInvoiceAmount[];
  findings: readonly ReportFindingSource[];
  /**
   * Each invoice's R1–R5 outcome in this count, as the rules run stored it. A run saved before outcomes were
   * stored is refused before the report is built (load.ts), so no check is ever assumed to have run.
   */
  outcomes: readonly ReportOutcome[];
};

export type ReportOutcome = {
  invoiceNumber: string;
  rule: string;
  outcome: "finding" | "none" | "not_evaluable" | "not_applicable" | "needs_info";
  missing?: string;
  /** R3: where the free time came from when the check ran. */
  basis?: "contract" | "printed";
  /** R3: why the printed free time could not be used either. */
  printed?: string;
};

export type SourceInvoice = {
  number: string;
  carrier: string;
  container: string;
  billed: string;
  currency: string;
  invoiceDate: string | null;
  partyId: string | null;
  lines: readonly ReportLine[];
  pdf: Uint8Array | null;
};

export type ReportBuild = {
  firmName: string;
  cityState: string;
  replyTo: string;
  signerName: string;
  signerTitle: string;
  customerName: string;
  reportNumber: string;
  /** A sample audit report: potential overcharges, nothing disputed or recovered. */
  sample: boolean;
  /** "In dispute", or "Potential overcharge" in a sample audit report. */
  amountLabel: string;
  /** The report's name on the cover and the summary page. */
  kicker: string;
  /** Set on a sample audit report: says plainly that nothing has been disputed or recovered. */
  notice: string | null;
  runId: string;
  finishedAt: Date;
  issuedLong: string;
  convention: "day0" | "day1";
  feeLabel: string;
  headline: Money[];
  other: Money[];
  letter: string[];
  /** What demurrage, detention and free time mean. On the cover. */
  terms: string;
  callout: { label: string; value: string; unit: string }[];
  re: string;
  attention: string;
  enclosure: string;
  summarySub: string;
  stats: { label: string; value: string; unit: string; note: string; mono: boolean }[];
  rows: {
    invoice: string;
    title: string;
    detail: string;
    billed: string;
    correct: string;
    dispute: string;
    amber: boolean;
  }[];
  /** One per currency of the rows. Amounts in different currencies are never added together. Empty without rows. */
  totals: { label: string; billed: string; correct: string; dispute: string }[];
  /** "Billed → remaining" when any card keeps an unresolved charge (see unresolvedCharge), else "Billed → correct". */
  balanceHeader: string;
  /** Shown under the findings table when it has no rows. */
  emptyFindings: string;
  amberNote: string | null;
  steps: string[];
  cards: {
    number: string;
    invoice: string;
    title: string;
    amount: string;
    amber: boolean;
    body: string;
    exhibitRef: string;
    /** Set when the invoice was more than 30 days old when the report was requested. */
    oldNotice: string | null;
    billed: string;
    correct: string;
    /** "Correct", or "Remaining after identified overcharges" when a charge is unresolved (see unresolvedCharge). */
    correctLabel: string;
    dispute: string;
    calc: CardCopy["calc"];
  }[];
  footnotes: { n: number; text: string }[];
  exhibits: {
    letter: string;
    who: string;
    caption: string;
    clips: ExhibitClip[];
  }[];
  exhibitIntro: string;
  scope: { invoice: string; date: string; billed: string; result: string; tag: boolean }[];
  /** Which rules were used for the invoices with findings. Null when no finding names them. */
  rulesTitle: string;
  rules: string | null;
  scopeTitle: string;
  scopeNoteTitle: string;
  scopeNote: string;
  methodTitle: string;
  method: string;
  limitsTitle: string;
  limits: string;
  /** Set-aside invoices and files closed as not audited. Never counted, totaled or described as checked. Empty when there are none. */
  notAudited: { invoice: string; reason: string; file?: boolean }[];
  notAuditedTitle: string;
  notAuditedNote: string;
  /** How many invoices and files were not audited, said near the top of the report. Null when none. */
  notAuditedSummary: string | null;
  /** What the report covers: invoices approved as of the queue time. On the cover and atop the CSV. */
  coverage: string;
  csv: string;
  /** A sample report's own result, carried inside its PDF for the page that opens it. Null in a customer's report. */
  summary: SampleSummary | null;
};

/** One invoice page to show. */
export type ExhibitClip = {
  invoiceNumber: string;
  pdf: Uint8Array;
  page: number;
  needles: Needle[];
  /**
   * Amounts that must be in the picture, one entry for each time they are printed on this page. If one can't be
   * found the whole page is shown. Null shows the whole page in any case.
   */
  required: readonly string[] | null;
};

export function buildReport(input: {
  firmName: string;
  cityState: string;
  replyTo: string;
  signerName: string;
  signerTitle: string;
  customerName: string;
  reportNumber: string;
  /**
   * A sample audit prospect's report. Every carrier of a prospect is listed for checking only, so its findings are
   * potential overcharges: shown with their amounts, labelled as such, and never called disputed or recovered.
   */
  sample?: boolean;
  runId: string;
  finishedAt: string;
  feeLabel: string;
  rates: readonly { partyId: string; bands: readonly RateBand[] }[];
  /** Rate bands of the contract version named on a finding. Used instead of `rates` when the finding has one. */
  versionRates?: readonly { versionId: string; bands: readonly RateBand[] }[];
  /**
   * False when the rules run recorded no settings version. Rates are then omitted
   * unless a finding names a contract version.
   */
  ratesRecorded?: boolean;
  /** Set on a run that recorded a time-limit policy. Older runs omit it and keep every finding. */
  timeLimitPolicy?: string | null;
  day0: ConventionSource;
  day1: ConventionSource;
  invoices: readonly SourceInvoice[];
  /** Invoices staff set aside and files closed as not audited (file: true), with the recorded reason. Not in `invoices` or any total. */
  notAudited?: readonly { invoice: string; reason: string; file?: boolean }[];
  /** When the export was queued (ISO). The report covers the scope captured then. */
  coveredAt: string;
}): ReportBuild {
  // The letterhead, signature and reply-to come from the firm profile. A reserved placeholder address
  // (name@firm.example and the like) is never printed: the report is refused until the profile is fixed.
  const firmText = [input.firmName, input.cityState, input.replyTo, input.signerName, input.signerTitle].join("\n");
  if (placeholderAddressesIn(firmText).length > 0) throw new ReportJobError("firm");
  const coverage = coverageLine(new Date(input.coveredAt));
  const sample = input.sample === true;
  const amountLabel = sample ? SAMPLE_AMOUNT_LABEL : AMOUNT_LABEL;
  // Invoices first, then files, each by name.
  const notAudited = [...(input.notAudited ?? [])].sort(
    (left, right) => Number(left.file === true) - Number(right.file === true) || left.invoice.localeCompare(right.invoice),
  );
  const day0 = policyFindings(input.day0, input.timeLimitPolicy);
  const day1 = policyFindings(input.day1, input.timeLimitPolicy);
  const finishedAt = new Date(input.finishedAt);
  const issuedLong = issuedDate(finishedAt);
  // Counted to the day the report was requested, which is never before the day the checks finished.
  const requestedOn = easternDay(new Date(input.coveredAt));
  const old = new Set(input.invoices.filter((invoice) => isOld(invoice.invoiceDate, requestedOn)).map((invoice) => invoice.number));
  const convention = lowerConvention(day0.total, day1.total);
  const chosen = convention === "day0" ? day0 : day1;
  const other = convention === "day0" ? day1 : day0;
  const invoices = new Map(input.invoices.map((invoice) => [invoice.number, invoice]));
  const currencyOf = (number: string): string => invoices.get(number)?.currency ?? "";
  const chosenAmount = new Map(chosen.invoices.map((invoice) => [invoice.number, invoice]));
  const otherAmount = new Map(other.invoices.map((invoice) => [invoice.number, invoice]));
  const findingsByInvoice = new Map<string, ReportFindingSource[]>();
  for (const finding of chosen.findings) {
    const list = findingsByInvoice.get(finding.invoiceNumber) ?? [];
    list.push(finding);
    findingsByInvoice.set(finding.invoiceNumber, list);
  }

  const catalog = new Map<string, number>();
  const mark = (citations: readonly string[]): string => markCitations(citations, catalog);

  const cards: ReportBuild["cards"] = [];
  const included = chosen.invoices
    .filter((invoice) => !invoice.doNotPursue && invoice.supersededBy === "" && cents(invoice.disputable) > 0)
    .sort(
      (left, right) =>
        byCurrency(currencyOf(left.number), currencyOf(right.number)) ||
        cents(right.disputable) - cents(left.disputable) ||
        left.number.localeCompare(right.number),
    );
  const letterByInvoice = new Map<string, string>();
  [...included]
    .sort((left, right) => left.number.localeCompare(right.number))
    .forEach((amount, index) => letterByInvoice.set(amount.number, exhibitLetter(index)));

  for (const amount of included) {
    const source = invoices.get(amount.number);
    const findings = findingsByInvoice.get(amount.number) ?? [];
    if (source === undefined || findings.length === 0) continue;
    const unrecorded = termsUnrecorded(input, findings);
    const bands = unrecorded ? [] : bandsFor(input, source.partyId, findings);
    const copy = cardCopy(findings, source.lines, bands, mark, source.currency, unrecorded, amount.disputable);
    const correct = minusAmount(source.billed, amount.disputable) ?? source.billed;
    const amber = (otherAmount.get(amount.number)?.disputable ?? amount.disputable) !== amount.disputable;
    const letter = letterByInvoice.get(amount.number) ?? exhibitLetter(cards.length);
    const money = (value: string) => formatMoney(value, source.currency);
    const calc = copy.correctTotal
      ? [...copy.calc, { label: "Correct total", value: money(correct), tag: false }]
      : copy.calc;
    cards.push({
      number: String(cards.length + 1).padStart(2, "0"),
      invoice: amount.number,
      title: copy.title,
      amount: money(amount.disputable),
      amber,
      body: copy.body,
      exhibitRef: amber ? `Exhibit ${letter} · day count on the scope page` : `Exhibit ${letter}`,
      oldNotice: old.has(amount.number) ? oldInvoiceNotice() : null,
      billed: money(source.billed),
      correct: money(correct),
      correctLabel: balanceLabels(unresolvedCharge(findings)).card,
      dispute: money(amount.disputable),
      calc,
    });
  }

  const rows = cards.map((card) => {
    const amount = chosenAmount.get(card.invoice);
    const source = invoices.get(card.invoice);
    const findings = findingsByInvoice.get(card.invoice) ?? [];
    const unrecorded = termsUnrecorded(input, findings);
    const bands = unrecorded ? [] : bandsFor(input, source?.partyId, findings);
    const copy = source === undefined ? null : cardCopy(findings, source.lines, bands, () => "", source.currency, unrecorded, amount?.disputable);
    return {
      invoice: card.invoice,
      title: copy?.tableTitle ?? card.title,
      detail: copy?.tableDetail ?? "",
      billed: card.billed,
      correct: card.correct,
      dispute: card.dispute,
      amber: (otherAmount.get(card.invoice)?.disputable ?? amount?.disputable) !== amount?.disputable,
    };
  });

  // Any card with an unresolved charge makes the balances "remaining", never "correct", across the report.
  const remaining = cards.some((card) => card.correctLabel !== balanceLabels(false).card);
  const checks = checksOf(chosen.outcomes);
  // Invoices with an issue whose amount can't be proven. Listed in Scope with the reason, never counted.
  const held = chosen.invoices.filter((invoice) => !invoice.doNotPursue && invoice.supersededBy === "" && (invoice.held ?? []).length > 0);
  const carrier = carrierPhrase(input.invoices.map((invoice) => invoice.carrier));
  const span = dateSpan(input.invoices.map((invoice) => invoice.invoiceDate ?? "").filter((date) => date !== ""));
  const findingCount = cards.reduce((sum, card) => sum + (findingsByInvoice.get(card.invoice)?.length ?? 0), 0);
  const billedAll = moneyByCurrency(input.invoices.filter((invoice) => invoice.billed !== "").map((invoice) => ({ currency: invoice.currency, amount: invoice.billed })));
  const currencies = [...new Set(cards.map((card) => currencyOf(card.invoice)))];
  const lead = cards[0];
  const leadFindings = lead === undefined ? [] : findingsByInvoice.get(lead.invoice) ?? [];
  const leadRule = leadRuleOf(leadFindings);
  // Amounts in two currencies have no largest one between them, so the letter names none.
  const largestText = lead === undefined || currencies.length > 1 || chosenAmount.get(lead.invoice) === undefined
    ? null
    : largestTextFor(leadRule, lead.dispute, leadFindings, lead.invoice);

  // No finding with an amount. The letter says none of the invoices contain a disputable charge only when
  // every check ran and none identified an issue: an unconfirmed finding or a check that could not run is
  // pointed to in Scope instead. Either way there are no charges to invite a dispute of.
  const quantified = cards.length > 0;
  const open = !quantified && (checks.unconfirmed.size > 0 || checks.skipped.size > 0 || held.length > 0);
  const letter = [
    `${reviewedParagraph(input.invoices.length, carrier, span)} ${open ? noConfirmedAmountSentence() : containSentence(cards.length)}`,
    quantified ? largestParagraph(largestText) : open ? "" : noFindingsParagraph(),
    quantified
      ? (sample ? sampleCloseParagraph(carrier) : approvalParagraph(carrier))
      : (sample ? sampleNoChargesCloseParagraph(carrier) : ""),
  ];

  const headline = [...chosen.total];
  const otherTotal = [...other.total];
  const compared = compareTotals(headline, otherTotal);
  const shownTotal = printedTotals(headline, billedAll);
  const otherShown = printedTotals(otherTotal, billedAll);
  const scopeRows = scopeOf(input.invoices, chosenAmount, cards, sample, checks, old);
  const differing = cards.filter((card) => card.amber);
  const otherMoney = (number: string): string => formatMoney(otherAmount.get(number)?.disputable ?? "0.00", currencyOf(number));
  const otherwise = differing.length === 0
    ? null
    : differing.length === 1
      ? otherwiseOne(differing[0]?.number ?? "", otherMoney(differing[0]?.invoice ?? ""), otherShown.join(" and "))
      : otherwiseMany(
          differing.map((card) => otherwisePart(card.number, otherMoney(card.invoice))),
          otherShown.join(" and "),
        );

  const rules = new Map<string, string[]>();
  for (const card of [...cards].sort((left, right) => left.invoice.localeCompare(right.invoice))) {
    for (const label of new Set((findingsByInvoice.get(card.invoice) ?? []).map((finding) => finding.ruleSet?.trim() ?? ""))) {
      if (label !== "") rules.set(label, [...(rules.get(label) ?? []), card.invoice]);
    }
  }

  const exhibits = [...included]
    .sort((left, right) => left.number.localeCompare(right.number))
    .map((amount) => {
    const source = invoices.get(amount.number);
    const findings = findingsByInvoice.get(amount.number) ?? [];
    const unrecorded = termsUnrecorded(input, findings);
    const bands = unrecorded ? [] : bandsFor(input, source?.partyId, findings);
    const copy = source === undefined ? null : cardCopy(findings, source.lines, bands, () => "", source.currency, unrecorded, amount.disputable);
    const letter = letterByInvoice.get(amount.number) ?? "";
    const extras = copy?.extraInvoices ?? [];
    const lines = source?.lines ?? [];
    // For a wrong total, every page that has a charge line is shown, not only the pages of the wrong figures.
    const linePages = copy?.everyLine === true ? lines.flatMap((line) => (typeof line.page === "number" ? [line.page] : [])) : [];
    const found = [...new Set([...(copy?.pages ?? []), ...linePages])].sort((left, right) => left - right);
    const pages = found.length > 0 ? found : [1];
    const totalPages = new Set(findings.flatMap((finding) => finding.evidence.flatMap((item) => (item.field === "total_due" && item.page !== null ? [item.page] : []))));
    const needles = copy?.needles ?? [];
    const clips: ReportBuild["exhibits"][number]["clips"] = [];
    for (const invoiceNumber of [...extras, amount.number]) {
      const file = invoices.get(invoiceNumber);
      if (file?.pdf === undefined || file.pdf === null) continue;
      const clipPages = invoiceNumber === amount.number ? pages : [1];
      for (const page of clipPages) {
        clips.push({
          invoiceNumber,
          pdf: file.pdf,
          page,
          needles,
          required: invoiceNumber !== amount.number || copy?.everyLine !== true
            ? []
            : lines.some((line) => typeof line.page !== "number")
              ? null
              : [...lines.filter((line) => line.page === page).map((line) => line.amount), ...(totalPages.has(page) ? [file.billed] : [])],
        });
      }
    }
    const who = extras.length === 0
      ? `${amount.number} · p.${pages.join(", ")}`
      : `${extras.join(" / ")} / ${amount.number}`;
    return {
      letter,
      who,
      caption: clips.length === 0 ? missingFileCaption() : (copy?.exhibit ?? ""),
      clips,
    };
  });

  const footnotes = [...catalog.entries()]
    .sort((left, right) => left[1] - right[1])
    .map(([text, n]) => ({ n, text }));

  const notAuditedLine = notAuditedSummary(notAudited.filter((item) => item.file !== true).length, notAudited.filter((item) => item.file === true).length);
  // Every invoice whose problem has no card: its amount is held, or could not be established.
  const withCard = new Set(cards.map((card) => card.invoice));
  const heldNumbers = new Set(held.map((invoice) => invoice.number));
  const unpriced = [...new Set([...held.map((invoice) => invoice.number), ...checks.unconfirmed])]
    .filter((number) => {
      const amount = chosenAmount.get(number);
      return !withCard.has(number) && amount !== undefined && !amount.doNotPursue && amount.supersededBy === "";
    })
    .sort((left, right) => left.localeCompare(right));
  const summary: SampleSummary | null = !sample
    ? null
    : {
        version: 1,
        report: input.reportNumber,
        invoices: input.invoices.length,
        withFindings: cards.length,
        money: billedAll.map((item) => {
          const over = headline.find((total) => total.currency === item.currency);
          return {
            over: over === undefined || cents(over.amount) <= 0 ? null : formatMoney(over.amount, over.currency),
            billed: formatMoney(item.amount, item.currency),
          };
        }),
        findings: [
          ...cards.map((card) => ({ invoice: card.invoice, title: card.title, amount: card.dispute, notice: card.oldNotice })),
          ...unpriced.map((number) => ({ invoice: number, title: heldNumbers.has(number) ? heldTitle() : unconfirmedTag(), amount: null, notice: old.has(number) ? oldInvoiceNotice() : null })),
        ],
        skipped: checks.skipped.size > 0,
        notAudited: notAuditedLine,
      };

  return {
    firmName: input.firmName,
    cityState: input.cityState,
    replyTo: input.replyTo,
    signerName: input.signerName,
    signerTitle: input.signerTitle,
    customerName: input.customerName,
    reportNumber: input.reportNumber,
    sample,
    amountLabel,
    kicker: sample ? "Sample demurrage and detention audit" : "Demurrage and detention audit",
    notice: sample ? sampleNotice() : null,
    runId: input.runId,
    finishedAt,
    issuedLong,
    convention,
    feeLabel: input.feeLabel,
    headline,
    other: otherTotal,
    letter,
    terms: termsParagraph(),
    callout: [
      { label: amountLabel, value: shownTotal.join("\n"), unit: "" },
      { label: "Invoices with findings", value: String(cards.length), unit: `of ${input.invoices.length}` },
      { label: "Our fee", value: input.feeLabel, unit: FEE_UNIT },
    ],
    re: reLine(input.reportNumber),
    attention: attentionLine(input.customerName),
    enclosure: sample ? sampleEnclosureLine(input.reportNumber) : enclosureLine(input.reportNumber),
    summarySub: summarySub(carrier, span, issuedLong),
    stats: [
      {
        label: amountLabel,
        value: shownTotal.join("\n"),
        unit: "",
        note: conventionNote(compared === "same" ? null : otherShown.join(" and ")),
        mono: false,
      },
      {
        label: "Invoices",
        value: String(input.invoices.length),
        unit: "",
        note: billedAll.length === 0 ? "" : billedNote(billedAll.map((item) => formatMoney(item.amount, item.currency)).join(" and ")),
        mono: false,
      },
      {
        label: "With findings",
        value: String(cards.length),
        unit: "",
        note: findingsNote(findingCount),
        mono: false,
      },
      {
        label: currencies.length > 1 ? `Largest in ${currencies[0] ?? ""}` : "Largest",
        value: lead?.invoice ?? "—",
        unit: "",
        note: lead === undefined || leadRule === null ? "None" : largestNote(ruleLabel(leadRule), lead.dispute),
        mono: lead !== undefined,
      },
    ],
    rows,
    totals: currencies.flatMap((currency) => totalRow(
      cards.filter((card) => currencyOf(card.invoice) === currency).map((card) => ({
        billed: invoices.get(card.invoice)?.billed ?? "0.00",
        dispute: chosenAmount.get(card.invoice)?.disputable ?? "0.00",
      })),
      currency,
      remaining,
    )),
    balanceHeader: balanceLabels(remaining).header,
    emptyFindings: emptyFindingsText(checks.unconfirmed.size > 0 || held.length > 0),
    amberNote: rows.some((row) => row.amber) ? amberNote() : null,
    steps: !quantified ? [] : sample ? sampleNextSteps(carrier, input.feeLabel) : nextSteps(carrier, input.feeLabel),
    cards,
    footnotes,
    exhibits,
    exhibitIntro: exhibitIntro(),
    scope: scopeRows,
    rulesTitle: "Rules used",
    rules: rules.size === 0 ? null : rulesUsed(rules),
    scopeTitle: "Scope, method and limitations",
    scopeNoteTitle: "How free-time days are counted.",
    scopeNote: scopeNote({
      chosen: convention,
      compared,
      otherwise,
    }),
    methodTitle: "Method",
    method: methodParagraph(checks.ran, checks.every, checks.skipped.size > 0, checks.printed.size > 0),
    limitsTitle: "Limitations",
    limits: sample ? sampleLimitationsParagraph() : limitationsParagraph(),
    notAudited,
    notAuditedTitle: NOT_AUDITED_TITLE,
    notAuditedNote: NOT_AUDITED_NOTE,
    notAuditedSummary: notAuditedLine,
    coverage,
    summary,
    csv: csvFrom({
      coverage,
      day0,
      day1,
      invoices: input.invoices,
      notAudited,
      held,
      findings: chosen.findings.filter((finding) => {
        const amount = chosenAmount.get(finding.invoiceNumber);
        return amount !== undefined && !amount.doNotPursue && amount.supersededBy === "" && cents(amount.disputable) > 0;
      }),
    }),
  };
}

export function reportNumber(year: number, sequence: number): string {
  return `${REPORT_SERIES}-${year}-${String(sequence).padStart(3, "0")}`;
}

export function issuedYear(finishedAt: Date): number {
  return zoned(finishedAt).year;
}

export function csvFrom(input: {
  /** The coverage sentence. It is the CSV's first row, above the column names. */
  coverage: string;
  day0: ConventionSource;
  day1: ConventionSource;
  invoices: readonly SourceInvoice[];
  findings: readonly ReportFindingSource[];
  notAudited?: readonly { invoice: string; reason: string; file?: boolean }[];
  /** Invoices whose amount is held. */
  held?: readonly ReportInvoiceAmount[];
}): string {
  const invoices = new Map(input.invoices.map((invoice) => [invoice.number, invoice]));
  const day0 = new Map(input.day0.invoices.map((invoice) => [invoice.number, invoice]));
  const day1 = new Map(input.day1.invoices.map((invoice) => [invoice.number, invoice]));
  const header = [
    "invoice",
    "carrier",
    "container",
    "check",
    "citation",
    "billed",
    "in dispute (day 1)",
    "in dispute (day 0)",
    "invoice date",
    "note",
  ];
  const lines = [csvCell(input.coverage), header.join(",")];
  const ordered = [...input.findings].sort((left, right) => left.invoiceNumber.localeCompare(right.invoiceNumber) || left.rule.localeCompare(right.rule));
  for (const finding of ordered) {
    const invoice = invoices.get(finding.invoiceNumber);
    const stored0 = day0.get(finding.invoiceNumber);
    const stored1 = day1.get(finding.invoiceNumber);
    if (stored1?.doNotPursue || stored1?.supersededBy) continue;
    lines.push(
      [
        finding.invoiceNumber,
        invoice?.carrier ?? "",
        invoice?.container ?? "",
        ruleLabel(finding.rule),
        finding.citations.join("; "),
        invoice?.billed ?? "",
        stored1?.disputable ?? "",
        stored0?.disputable ?? "",
        invoice?.invoiceDate ?? "",
        "",
      ].map(csvCell).join(","),
    );
  }
  // A held amount is blank, never 0.00, with the reason in the note.
  for (const item of input.held ?? []) {
    const invoice = invoices.get(item.number);
    lines.push(
      [item.number, invoice?.carrier ?? "", invoice?.container ?? "", "Amount held", "", invoice?.billed ?? "", "", "", invoice?.invoiceDate ?? "", (item.held ?? []).join(" ")]
        .map(csvCell)
        .join(","),
    );
  }
  // Not audited rows have no amounts: blank, never 0.00. A file is named in the invoice column as "File: <name>".
  for (const item of input.notAudited ?? []) {
    lines.push([notAuditedLabel(item), "", "", NOT_AUDITED_TITLE, "", "", "", "", "", `Reason recorded: ${item.reason}`].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

/** One currency's total row: what was billed on the invoices with findings, less what was found. */
function totalRow(rows: readonly { billed: string; dispute: string }[], currency: string, remaining: boolean): ReportBuild["totals"] {
  const billed = sumAmounts(rows.map((row) => row.billed));
  const correct = sumAmounts(rows.map((row) => rawAmount(minusAmount(row.billed, row.dispute) ?? row.billed)));
  const dispute = sumAmounts(rows.map((row) => row.dispute));
  if (billed === null || correct === null || dispute === null) return [];
  const money = (value: string) => formatMoney(value, currency);
  return [{ label: findingsTotalLabel(money(billed), money(correct), remaining), billed: money(billed), correct: money(correct), dispute: money(dispute) }];
}

/** US dollars first, then the other currencies by code. */
function byCurrency(left: string, right: string): number {
  if (left === right) return 0;
  if (left === "USD") return -1;
  if (right === "USD") return 1;
  return left < right ? -1 : 1;
}

/** One sum per currency. An amount that is not a plain two-decimal amount leaves its currency out, as it always did. */
function moneyByCurrency(items: readonly Money[]): Money[] {
  return [...new Set(items.map((item) => item.currency))].sort(byCurrency).flatMap((currency) => {
    const amount = sumAmounts(items.filter((item) => item.currency === currency).map((item) => item.amount));
    return amount === null ? [] : [{ currency, amount: rawAmount(amount) }];
  });
}

/** Each currency's total above zero, or one zero in the currency billed. */
function printedTotals(totals: readonly Money[], billed: readonly Money[]): string[] {
  const shown = totals.filter((total) => cents(total.amount) > 0).sort((left, right) => byCurrency(left.currency, right.currency));
  if (shown.length > 0) return shown.map((total) => formatMoney(total.amount, total.currency));
  return [formatMoney("0.00", billed[0]?.currency ?? totals[0]?.currency ?? "USD")];
}

/** How the chosen count compares with the other one, over every currency. */
function compareTotals(chosen: readonly Money[], other: readonly Money[]): "lower" | "same" | "mixed" {
  const left = new Map(chosen.map((total) => [total.currency, cents(total.amount)]));
  const right = new Map(other.map((total) => [total.currency, cents(total.amount)]));
  const deltas = [...new Set([...left.keys(), ...right.keys()])].map((currency) => (left.get(currency) ?? 0) - (right.get(currency) ?? 0));
  if (deltas.every((delta) => delta === 0)) return "same";
  return deltas.every((delta) => delta <= 0) ? "lower" : "mixed";
}

/** True from the 31st day after the invoice date. An invoice without a readable date is never called old. */
function isOld(invoiceDate: string | null, requestedOn: string): boolean {
  if (invoiceDate === null || !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) return false;
  return addDays(invoiceDate, OLD_INVOICE_DAYS) < requestedOn;
}

/** The calendar day in New York, as YYYY-MM-DD. */
function easternDay(date: Date): string {
  const { year, month, day } = zoned(date);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function scopeOf(
  invoices: readonly SourceInvoice[],
  chosen: ReadonlyMap<string, ReportInvoiceAmount>,
  cards: readonly { number: string; invoice: string }[],
  sample: boolean,
  checks: {
    skipped: ReadonlyMap<string, readonly { rule: CheckRule; reason: string }[]>;
    unconfirmed: ReadonlySet<string>;
    printed: ReadonlySet<string>;
  },
  old: ReadonlySet<string>,
): ReportBuild["scope"] {
  const cardOf = new Map(cards.map((card) => [card.invoice, card.number]));
  return [...invoices]
    .sort((left, right) => left.number.localeCompare(right.number))
    .map((invoice) => {
      const amount = chosen.get(invoice.number);
      const card = cardOf.get(invoice.number);
      const notChecked = checks.skipped.get(invoice.number) ?? [];
      const reasons = amount?.held ?? [];
      // An issue whose amount is held or not established: named, never counted.
      const notes = [
        ...(reasons.length > 0 ? [heldText(reasons)] : checks.unconfirmed.has(invoice.number) ? [unconfirmedTag()] : []),
        // A problem with an amount says this next to its finding. One without a finding of its own says it here.
        ...(card === undefined && old.has(invoice.number) && (reasons.length > 0 || checks.unconfirmed.has(invoice.number)) ? [oldInvoiceNotice()] : []),
        ...(notChecked.length === 0 ? [] : [notCheckedText(notChecked)]),
      ];
      const note = notes.length === 0 ? null : notes.join(" · ");
      // Which free time the check used, when it was the invoice's own. It is not a reason to drop "No findings".
      const basis = checks.printed.has(invoice.number) ? ` · ${printedBasisNote()}` : "";
      const row = (result: string, tag: boolean) => ({
        invoice: invoice.number,
        date: invoice.invoiceDate ?? "",
        billed: formatMoney(invoice.billed, invoice.currency),
        result: `${result}${basis}`,
        tag,
      });
      if (amount?.doNotPursue) return row(doNotPursueTag(), true);
      if (amount?.supersededBy) return row(supersededTag(amount.supersededBy), true);
      if (card !== undefined) return row(note === null ? findingResult(card) : `${findingResult(card)} · ${note}`, false);
      // "No findings" only when every check that applies ran and none identified an issue.
      if (amount !== undefined && cents(amount.disputable) === 0) return row(note ?? noFindingsTag(), true);
      const noAmount = sample ? sampleNoAmountTag() : noAmountTag();
      return row(note === null ? noAmount : `${noAmount} · ${note}`, true);
    });
}

/**
 * Which checks ran, which could not run on which invoice, and which invoices have an R1 or R5 issue whose
 * amount is not established. A check could not run when its outcome is not_evaluable, or needs_info for R2
 * (no date to count from) or R3 (no contract terms). needs_info on R1 or R5 means the check ran and identified
 * an issue whose amount could not be established: it counts as ran, and the invoice is listed as unconfirmed.
 * Its amount is never counted: the rules run records no disputable amount for it.
 * not_applicable is neither: the rules do not call for that check on that invoice.
 */
function checksOf(outcomes: readonly ReportOutcome[]): {
  ran: CheckRule[];
  every: boolean;
  skipped: Map<string, { rule: CheckRule; reason: string }[]>;
  unconfirmed: Set<string>;
  printed: Set<string>;
} {
  const skipped = new Map<string, { rule: CheckRule; reason: string }[]>();
  const unconfirmed = new Set<string>();
  const printed = new Set<string>();
  const ranOn = new Map<CheckRule, Set<string>>(CHECKS.map((rule) => [rule, new Set<string>()]));
  const numbers = new Set<string>();
  for (const item of outcomes) {
    const rule = CHECKS.find((check) => check === item.rule);
    if (rule === undefined) continue;
    numbers.add(item.invoiceNumber);
    const notRun = item.outcome === "not_evaluable" || (item.outcome === "needs_info" && (rule === "R2" || rule === "R3"));
    if (notRun) {
      const list = skipped.get(item.invoiceNumber) ?? [];
      if (!list.some((entry) => entry.rule === rule)) list.push({ rule, reason: notCheckedReason(rule, item.outcome, item.missing, item.printed) });
      skipped.set(item.invoiceNumber, list);
      continue;
    }
    if (item.outcome === "not_applicable") continue;
    if (item.outcome === "needs_info") unconfirmed.add(item.invoiceNumber);
    if (rule === "R3" && item.basis === "printed") printed.add(item.invoiceNumber);
    ranOn.get(rule)?.add(item.invoiceNumber);
  }
  const ran = CHECKS.filter((rule) => (ranOn.get(rule)?.size ?? 0) > 0);
  const every = ran.every((rule) => [...numbers].every((number) => ranOn.get(rule)?.has(number) === true));
  return { ran, every, skipped, unconfirmed, printed };
}

function largestTextFor(rule: string | null, amount: string, findings: readonly ReportFindingSource[], invoice: string): string | null {
  if (rule === null) return null;
  const alsoBilled = overlapInvoices(findings);
  if (alsoBilled.length > 0 && (rule === "R3" || rule === "R4" || rule === "R5")) return largestR3AndR5(amount, invoice, alsoBilled);
  if (rule === "R2") return largestR2(invoice, gapOf(findings.find((finding) => finding.rule === "R2")?.explain ?? ""));
  if (rule === "R3") return largestR3(amount, invoice);
  if (rule === "R4") {
    const errors = mathErrors(findings);
    return largestR4(amount, invoice, errors.lines, errors.total);
  }
  if (rule === "R5") {
    const earlier = earlierOf(findings.find((finding) => finding.rule === "R5")?.explain ?? "");
    return largestR5(amount, invoice, earlier ?? "an earlier invoice");
  }
  if (rule === "R1") return largestR1(amount, invoice);
  return largestManual(amount, invoice);
}

function leadRuleOf(findings: readonly ReportFindingSource[]): string | null {
  let lead: ReportFindingSource | null = null;
  for (const finding of findings) {
    if (lead === null || cents(finding.amount) > cents(lead.amount)) lead = finding;
  }
  return lead?.rule ?? null;
}

function gapOf(explain: string): number | null {
  const match = /, (\d+) days? later\.$/.exec(explain);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

function earlierOf(explain: string): string | null {
  const match = /^(\S+) charged /.exec(explain);
  return match?.[1] ?? null;
}

function lowerConvention(day0: readonly Money[], day1: readonly Money[]): "day0" | "day1" {
  const left = new Map(day0.map((total) => [total.currency, cents(total.amount)]));
  const right = new Map(day1.map((total) => [total.currency, cents(total.amount)]));
  const currencies = [...new Set([...left.keys(), ...right.keys()])].sort();
  let sign = 0;
  for (const currency of currencies) {
    const delta = (left.get(currency) ?? 0) - (right.get(currency) ?? 0);
    if (delta === 0) continue;
    const next = delta < 0 ? -1 : 1;
    if (sign !== 0 && sign !== next) return "day1";
    sign = next;
  }
  // A tie uses day 1, which counts the availability day as a free day.
  if (sign < 0) return "day0";
  return "day1";
}

function markCitations(citations: readonly string[], catalog: Map<string, number>): string {
  if (citations.length === 0) return "";
  const text = citationFootnote(citations);
  if (text === "") return "";
  const existing = catalog.get(text);
  if (existing !== undefined) return superscript(existing);
  const n = catalog.size + 1;
  catalog.set(text, n);
  return superscript(n);
}

function superscript(n: number): string {
  const digits = "⁰¹²³⁴⁵⁶⁷⁸⁹";
  return String(n)
    .split("")
    .map((digit) => digits[Number(digit)] ?? digit)
    .join("");
}

function exhibitLetter(index: number): string {
  return String.fromCharCode("A".charCodeAt(0) + index);
}

function issuedDate(date: Date): string {
  const parts = zoned(date);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${months[parts.month - 1]} ${parts.day}, ${parts.year}`;
}

/** The coverage sentence, with the queue time in Eastern time. */
export function coverageLine(queuedAt: Date): string {
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(queuedAt);
  return `Covers invoices approved as of ${issuedDate(queuedAt)}, ${time} ET. Invoices received after that will be in a later report.`;
}

function zoned(date: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day") };
}

function rawAmount(formatted: string): string {
  return formatted.replaceAll(",", "");
}

function cents(amount: string): number {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(amount.replaceAll(",", ""));
  if (match?.[2] === undefined || match[3] === undefined) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 100 + Number(match[3]));
}

function termsUnrecorded(
  input: { ratesRecorded?: boolean },
  findings: readonly ReportFindingSource[],
): boolean {
  if (input.ratesRecorded !== false) return false;
  // A printed-basis finding names its own terms in its explanation. No stored terms are expected.
  if (findings.some((finding) => finding.rule === "R3" && finding.freeTimeBasis === "printed")) return false;
  const versionId = findings.find((finding) => finding.rule === "R3")?.contractVersionId;
  return !(typeof versionId === "string" && versionId !== "");
}

function bandsFor(
  input: {
    rates: readonly { partyId: string; bands: readonly RateBand[] }[];
    versionRates?: readonly { versionId: string; bands: readonly RateBand[] }[];
  },
  partyId: string | null | undefined,
  findings: readonly ReportFindingSource[],
): readonly RateBand[] {
  // Contract or settings rates never describe a finding priced from the invoice's own printed free time.
  if (findings.some((finding) => finding.rule === "R3" && finding.freeTimeBasis === "printed")) return [];
  const versionId = findings.find((finding) => finding.rule === "R3")?.contractVersionId;
  if (typeof versionId === "string" && versionId !== "") {
    return input.versionRates?.find((rate) => rate.versionId === versionId)?.bands ?? [];
  }
  if (partyId === undefined || partyId === null) return [];
  return input.rates.find((rate) => rate.partyId === partyId)?.bands ?? [];
}

export const NOT_AUDITED_TITLE = "Not audited";
export const NOT_AUDITED_NOTE =
  "We could not read these invoices and files reliably, so we did not audit them. They are not included in the invoice counts, billed totals or amounts in dispute in this report, and this report makes no finding about them either way. Their amounts are unknown, not zero.";

/** How a Not audited row names its subject: the invoice number, or the file by name. */
export function notAuditedLabel(item: { invoice: string; file?: boolean }): string {
  return item.file === true ? `File: ${item.invoice}` : item.invoice;
}

/** Near the top of the report: how many invoices and files were not audited. Null when none. */
export function notAuditedSummary(invoices: number, files: number): string | null {
  if (invoices === 0 && files === 0) return null;
  const parts: string[] = [];
  if (invoices > 0) parts.push(invoices === 1 ? "1 invoice" : `${invoices} invoices`);
  if (files > 0) parts.push(files === 1 ? "1 file" : `${files} files`);
  const subject = parts.join(" and ");
  const verb = invoices + files === 1 ? "was" : "were";
  return `${subject} ${verb} not audited. See ${NOT_AUDITED_TITLE} at the end for the list and the reasons recorded. The amounts are unknown and are not counted in this report.`;
}

/**
 * One CSV cell. A value a spreadsheet would run as a formula (=, +, -, @, tab or carriage return
 * first) gets a leading apostrophe, unless it is a plain number such as -12.50.
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) return `"${safe.replaceAll("\"", "\"\"")}"`;
  return safe;
}

export function csvInvoiceTotals(csv: string, column: "in dispute (day 1)" | "in dispute (day 0)"): Map<string, string> {
  const rows = parseCsv(csv);
  const headerAt = rows.findIndex((row) => row[0] === "invoice");
  const header = rows[headerAt] ?? [];
  const invoiceAt = header.indexOf("invoice");
  const amountAt = header.indexOf(column);
  const totals = new Map<string, string>();
  for (const cells of rows.slice(headerAt + 1)) {
    const invoice = cells[invoiceAt];
    const amount = cells[amountAt];
    if (invoice === undefined || amount === undefined) continue;
    totals.set(invoice, amount);
  }
  return totals;
}

/** Parses CSV text into rows (RFC 4180: quoted cells may hold commas, quotes and line breaks). */
export function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < csv.length; index += 1) {
    const char = csv[index];
    if (quoted) {
      if (char === "\"" && csv[index + 1] === "\"") {
        current += "\"";
        index += 1;
      } else if (char === "\"") quoted = false;
      else current += char;
      continue;
    }
    if (char === "\"") quoted = true;
    else if (char === ",") {
      row.push(current);
      current = "";
    } else if (char === "\n") {
      row.push(current);
      rows.push(row);
      row = [];
      current = "";
    } else current += char;
  }
  if (current !== "" || row.length > 0) {
    row.push(current);
    rows.push(row);
  }
  return rows;
}
