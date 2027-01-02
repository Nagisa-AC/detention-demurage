import { addDays, CAP_UNAVAILABLE, NO_PRINTED_TOTAL, placeholderAddressesIn } from "dd-core";
import type { SampleSummary, SampleSummaryWhy } from "dd-core/sample-summary";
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
  largestNote,
  amountRules,
  dayCountText,
  largestParagraph,
  largestText,
  leftOutSentences,
  limitText,
  notShown,
  problemText,
  unknownTotalLabel,
  limitationsParagraph,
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
  emptyFindingsText,
  freeTimeIsLineError,
  checksNote,
  notCheckedReason,
  notCheckedText,
  printedBasisNote,
  otherwiseMany,
  otherwiseOne,
  otherwisePart,
  reLine,
  reviewedParagraph,
  sampleCloseParagraph,
  sampleNoChargesCloseParagraph,
  sampleEnclosureLine,
  sampleLimitationsParagraph,
  sampleNextSteps,
  sampleNotice,
  scopeNote,
  summarySub,
  supersededTag,
  CHECKS,
  type CardCopy,
  type EarlierLookup,
  type LimitReason,
  type CheckRule,
  type Needle,
  type RateBand,
  type ReportFindingInput,
  type ReportLine,
} from "./wording.js";

export type Money = { currency: string; amount: string };

/**
 * Amounts, findings and outcomes name their invoice by its internal id, never by its printed number: two companies can
 * use the same number.
 */
export type ReportInvoiceAmount = {
  invoiceId: string;
  disputable: string;
  currency: string;
  doNotPursue: boolean;
  /** The printed number of the invoice that replaced this one. Empty when none did. */
  supersededBy: string;
  /** Why no amount could be proven for this invoice, one sentence per reason. Absent or empty when nothing holds it. */
  held?: readonly string[];
};

export type ReportFindingSource = ReportFindingInput & {
  invoiceId: string;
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
  invoiceId: string;
  rule: string;
  outcome: "finding" | "none" | "not_evaluable" | "not_applicable" | "needs_info";
  missing?: string;
  /** R3: where the free time came from when the check ran. */
  basis?: "contract" | "printed";
  /** R3: why the printed free time could not be used either. */
  printed?: string;
};

export type SourceInvoice = {
  id: string;
  number: string;
  carrier: string;
  container: string;
  /** The printed total. Null when it is missing or can't be read: unknown, never zero. */
  billed: string | null;
  currency: string;
  invoiceDate: string | null;
  partyId: string | null;
  lines: readonly ReportLine[];
  pdf: Uint8Array | null;
};

/** `carrier` and `invoiceDate` tell it from another invoice with the same number. */
export type NotAuditedItem = { invoice: string; reason: string; file?: boolean; carrier?: string; invoiceDate?: string | null };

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
  /** "Potential overcharge" in both reports: nothing has been sent to a carrier. */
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
  /** Under the findings table when a check could not run on some invoice. Null when every check ran. */
  checksNote: string | null;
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
  invoiceId: string;
  pdf: Uint8Array;
  page: number;
  needles: Needle[];
  /**
   * What the pictures of this invoice must show. Each is looked for on every page of the invoice in the exhibit. The
   * pages are shown whole unless every one of them is found, and none can be read two ways.
   */
  must: readonly Needle[];
  /**
   * Amounts that must be in the picture, one entry for each time they are printed on this page. The whole page is shown
   * unless every one of them is certain to be in the picture. Null shows the whole page in any case.
   */
  required: readonly string[] | null;
  /** The daily rates of this page's charges. An amount that is also a rate is never certain. */
  rates: readonly string[];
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
  notAudited?: readonly NotAuditedItem[];
  /** When the export was queued (ISO). The report covers the scope captured then. */
  coveredAt: string;
}): ReportBuild {
  // The letterhead, signature and reply-to come from the firm profile. A reserved placeholder address
  // (name@firm.example and the like) is never printed: the report is refused until the profile is fixed.
  const firmText = [input.firmName, input.cityState, input.replyTo, input.signerName, input.signerTitle].join("\n");
  if (placeholderAddressesIn(firmText).length > 0) throw new ReportJobError("firm");
  const coverage = coverageLine(new Date(input.coveredAt));
  const sample = input.sample === true;
  const amountLabel = AMOUNT_LABEL;
  const labels = invoiceLabels(input.invoices, input.notAudited ?? []);
  const nameOf = (id: string): string => labels.byId.get(id) ?? "";
  // Invoices first, then files, each by name.
  const notAudited = (input.notAudited ?? [])
    .map((item) => ({ item, shown: { invoice: labels.notAudited(item), reason: item.reason, ...(item.file === undefined ? {} : { file: item.file }) } }))
    .sort((left, right) => Number(left.item.file === true) - Number(right.item.file === true) || left.shown.invoice.localeCompare(right.shown.invoice));
  const day0 = policyFindings(input.day0, input.timeLimitPolicy);
  const day1 = policyFindings(input.day1, input.timeLimitPolicy);
  const finishedAt = new Date(input.finishedAt);
  const issuedLong = issuedDate(finishedAt);
  // Counted to the day the report was requested, which is never before the day the checks finished.
  const requestedOn = easternDay(new Date(input.coveredAt));
  const old = new Set(input.invoices.filter((invoice) => isOld(invoice.invoiceDate, requestedOn)).map((invoice) => invoice.id));
  const convention = lowerConvention(day0.total, day1.total);
  const chosen = convention === "day0" ? day0 : day1;
  const other = convention === "day0" ? day1 : day0;
  const invoices = new Map(input.invoices.map((invoice) => [invoice.id, invoice]));
  const currencyOf = (id: string): string => invoices.get(id)?.currency ?? "";
  const chosenAmount = new Map(chosen.invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const otherAmount = new Map(other.invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const findingsByInvoice = byInvoice(chosen.findings);

  const catalog = new Map<string, number>();
  const mark = (citations: readonly string[]): string => markCitations(citations, catalog);

  const byName = (left: string, right: string): number => nameOf(left).localeCompare(nameOf(right)) || left.localeCompare(right);
  // The same cards twice: with the invoice id to join on here, and as printed, without it.
  const cards: (ReportBuild["cards"][number] & { id: string })[] = [];
  const printedCards: ReportBuild["cards"] = [];
  const included = chosen.invoices
    .filter((invoice) => !invoice.doNotPursue && invoice.supersededBy === "" && cents(invoice.disputable) > 0)
    .sort(
      (left, right) =>
        byCurrency(currencyOf(left.invoiceId), currencyOf(right.invoiceId)) ||
        cents(right.disputable) - cents(left.disputable) ||
        byName(left.invoiceId, right.invoiceId),
    );
  const letterByInvoice = new Map<string, string>();
  [...included]
    .sort((left, right) => byName(left.invoiceId, right.invoiceId))
    .forEach((amount, index) => letterByInvoice.set(amount.invoiceId, exhibitLetter(index)));
  /** One invoice's explanation, the same everywhere the report gives it. */
  const copyOf = (id: string, marked: (citations: readonly string[]) => string): CardCopy | null => {
    const source = invoices.get(id);
    const findings = findingsByInvoice.get(id) ?? [];
    if (source === undefined || findings.length === 0) return null;
    const unrecorded = termsUnrecorded(input, findings);
    const bands = unrecorded ? [] : bandsFor(input, source.partyId, findings);
    const disputable = chosenAmount.get(id)?.disputable ?? null;
    const balance = source.billed === null || disputable === null ? null : minusAmount(source.billed, disputable);
    return cardCopy(findings, source.lines, bands, marked, source.currency, unrecorded, disputable, earlierFor(source, input.invoices, nameOf), nameOf(id), balance === null ? null : rawAmount(balance));
  };

  const rows: ReportBuild["rows"] = [];
  /** Invoices whose free-time amount is not all for free days. */
  const splitById = new Map<string, NonNullable<CardCopy["split"]>>();
  for (const { invoiceId: id, disputable } of included) {
    const source = invoices.get(id);
    const findings = findingsByInvoice.get(id) ?? [];
    const copy = copyOf(id, mark);
    if (source === undefined || copy === null) continue;
    const money = (value: string) => formatMoney(value, source.currency);
    const left = source.billed === null ? null : minusAmount(source.billed, disputable);
    const billed = source.billed === null ? notShown() : money(source.billed);
    // Nothing is taken from an unknown total: what is left is unknown too.
    const correct = left === null ? notShown() : money(left);
    const amber = (otherAmount.get(id)?.disputable ?? disputable) !== disputable;
    const letter = letterByInvoice.get(id) ?? "";
    const card = {
      number: String(cards.length + 1).padStart(2, "0"),
      invoice: nameOf(id),
      title: copy.title,
      amount: money(disputable),
      amber,
      body: copy.body,
      exhibitRef: amber ? `Exhibit ${letter} · day count on the scope page` : `Exhibit ${letter}`,
      oldNotice: old.has(id) ? oldInvoiceNotice() : null,
      billed,
      correct,
      correctLabel: balanceLabels(unresolvedCharge(findings)).card,
      dispute: money(disputable),
      calc: copy.correctTotal && left !== null ? [...copy.calc, { label: "Correct total", value: correct, tag: false }] : copy.calc,
    };
    printedCards.push(card);
    cards.push({ id, ...card });
    if (copy.split !== null) splitById.set(id, copy.split);
    rows.push({ invoice: nameOf(id), title: copy.tableTitle, detail: copy.tableDetail, billed, correct, dispute: money(disputable), amber });
  }

  // Any card with an unresolved charge makes the balances "remaining", never "correct", across the report.
  const remaining = cards.some((card) => card.correctLabel !== balanceLabels(false).card);
  const checks = checksOf(chosen.outcomes);
  // Invoices with an issue whose amount can't be proven. Listed in Scope with the reason, never counted.
  const held = chosen.invoices.filter((invoice) => !invoice.doNotPursue && invoice.supersededBy === "" && (invoice.held ?? []).length > 0);
  const problems = problemsOf({ input, chosen, other, chosenAmount, otherAmount, currencyOf });
  // A finding in this count with no amount in either count, such as one a reviewer recorded by hand.
  for (const invoice of chosen.invoices) {
    const id = invoice.invoiceId;
    const counted = !invoice.doNotPursue && invoice.supersededBy === "" && (cents(invoice.disputable) > 0 || (invoice.held ?? []).length > 0);
    if (!counted && findingsByInvoice.has(id) && !problems.has(id)) checks.unconfirmed.add(id);
  }
  const carrier = carrierPhrase(input.invoices.map((invoice) => invoice.carrier));
  const span = dateSpan(input.invoices.map((invoice) => invoice.invoiceDate ?? "").filter((date) => date !== ""));
  const charges = ["demurrage", "detention"].filter((charge) => input.invoices.some((invoice) => invoice.lines.some((line) => line.charge === charge)));
  const findingCount = cards.reduce((sum, card) => sum + (findingsByInvoice.get(card.id)?.length ?? 0), 0);
  const billedAll = billedByCurrency(input.invoices);
  const billedKnown = billedAll.flatMap((item) => (item.amount === null ? [] : [formatMoney(item.amount, item.currency)]));
  const totalsMissing = input.invoices.filter((invoice) => invoice.billed === null).length;
  const currencies = [...new Set(cards.map((card) => currencyOf(card.id)))];
  const lead = cards[0];
  const leadFindings = lead === undefined ? [] : findingsByInvoice.get(lead.id) ?? [];
  const leadSource = lead === undefined ? undefined : invoices.get(lead.id);
  // Amounts in two currencies have no largest one between them, so the letter names none.
  const largest = lead === undefined || leadSource === undefined || currencies.length > 1
    ? null
    : largestText(leadFindings, leadSource.lines, lead.dispute, lead.invoice, leadSource.currency, earlierFor(leadSource, input.invoices, nameOf));

  // No finding with an amount. The letter says none of the invoices contain a disputable charge only when
  // every check ran and none identified an issue: an unconfirmed finding, a problem the report can't pursue or a
  // check that could not run is pointed to in Scope instead. Either way there are no charges to invite a dispute of.
  const quantified = cards.length > 0;
  const open = !quantified && (checks.unconfirmed.size > 0 || checks.skipped.size > 0 || held.length > 0 || problems.size > 0);
  const letter = [
    `${reviewedParagraph(input.invoices.length, carrier, span, charges)} ${[
      open ? noConfirmedAmountSentence(problems.size > 0) : containSentence(cards.length),
      ...leftOutSentences(countOf(problems, "limit"), countOf(problems, "days"), quantified),
    ].join(" ")}`,
    quantified ? largestParagraph(largest) : open ? "" : noFindingsParagraph(),
    quantified
      ? (sample ? sampleCloseParagraph(carrier) : approvalParagraph(carrier))
      : (sample ? sampleNoChargesCloseParagraph(carrier) : ""),
  ];

  const headline = [...chosen.total];
  const otherTotal = [...other.total];
  const compared = compareTotals(headline, otherTotal);
  const shownTotal = printedTotals(headline, billedAll);
  const otherShown = printedTotals(otherTotal, billedAll);
  const scopeRows = scopeOf({
    invoices: [...input.invoices].sort((left, right) => byName(left.id, right.id)),
    chosen: chosenAmount,
    cards,
    checks,
    old,
    problems,
    nameOf,
    replacement: (invoice, number) => labels.replacement(invoice, number),
  });
  const otherMoney = (id: string): string => formatMoney(otherAmount.get(id)?.disputable ?? "0.00", currencyOf(id));
  // Every invoice whose amount the other count changes, with a finding here or not, so the parts explain that total.
  const differing = [
    ...cards.filter((card) => card.amber).map((card) => otherwisePart(`finding ${card.number}`, otherMoney(card.id))),
    ...[...problems.entries()].filter(([, found]) => found.some((item) => item.why === "days" && item.counted)).map(([id]) => otherwisePart(nameOf(id), otherMoney(id))),
  ];
  const otherwise = differing.length === 0
    ? null
    : differing.length === 1
      ? otherwiseOne(differing[0] ?? "", otherShown.join(" and "))
      : otherwiseMany(differing, otherShown.join(" and "));

  const rules = new Map<string, string[]>();
  for (const card of [...cards].sort((left, right) => byName(left.id, right.id))) {
    for (const label of new Set((findingsByInvoice.get(card.id) ?? []).map((finding) => finding.ruleSet?.trim() ?? ""))) {
      if (label !== "") rules.set(label, [...(rules.get(label) ?? []), card.invoice]);
    }
  }

  const exhibits = [...included]
    .sort((left, right) => byName(left.invoiceId, right.invoiceId))
    .flatMap(({ invoiceId: id }) => {
      const source = invoices.get(id);
      const copy = copyOf(id, () => "");
      if (source === undefined || copy === null) return [];
      const totalPages = (findingsByInvoice.get(id) ?? []).flatMap((finding) => finding.evidence.flatMap((item) => (item.field === "total_due" && item.page !== null ? [item.page] : [])));
      const wanted = source.lines.filter((line) => copy.requiredLines.includes(line.id));
      const shown = [
        ...copy.extraInvoices.flatMap((extra) => {
          const file = extra.id === null ? undefined : invoices.get(extra.id);
          return file === undefined ? [] : [{ file, name: extra.label, pages: [] as number[], lines: sharedLines(file, wanted), must: extra.must ?? [], total: null }];
        }),
        { file: source, name: nameOf(id), pages: copy.pages, lines: wanted, must: copy.must, total: copy.requiredTotal ? { amount: source.billed, pages: totalPages } : null },
      ];
      const clips: ExhibitClip[] = [];
      for (const { file, pages, lines, total, must } of shown) {
        if (file.pdf === null) continue;
        for (const page of pagesOf(pages, lines)) {
          const amounts = lines.filter((line) => line.page === page).map((line) => line.amount);
          // The total is looked for when the finding is about it, and when it is the same amount as a charge here:
          // finding that number once could then mean the total alone.
          const totals = total !== null ? (total.pages.includes(page) ? [total.amount] : []) : file.billed !== null && amounts.includes(file.billed) ? [file.billed] : [];
          const unplaced = lines.some((line) => typeof line.page !== "number") || totals.includes(null);
          clips.push({
            invoiceId: file.id,
            pdf: file.pdf,
            page,
            needles: copy.needles,
            must,
            required: unplaced ? null : [...amounts, ...totals.filter((amount) => amount !== null)],
            rates: file.lines.map((line) => line.rate),
          });
        }
      }
      return [{
        letter: letterByInvoice.get(id) ?? "",
        who: shown.length === 1 ? `${nameOf(id)} · p.${pagesOf(copy.pages, wanted).join(", ")}` : shown.map((item) => item.name).join(" / "),
        caption: clips.length === 0 ? missingFileCaption() : copy.exhibit,
        clips,
      }];
    });

  const footnotes = [...catalog.entries()]
    .sort((left, right) => left[1] - right[1])
    .map(([text, n]) => ({ n, text }));

  const notAuditedLine = notAuditedSummary(notAudited.filter(({ item }) => item.file !== true).length, notAudited.filter(({ item }) => item.file === true).length);
  // Every invoice whose problem has no card: its amount is held, could not be established, or is not pursued.
  const withCard = new Set(cards.map((card) => card.id));
  const heldIds = new Set(held.map((invoice) => invoice.invoiceId));
  const unpriced = input.invoices
    .filter((invoice) => !withCard.has(invoice.id))
    .sort((left, right) => byName(left.id, right.id))
    .flatMap(({ id }): { id: string; title: string; why: SampleSummaryWhy }[] => {
      const amount = chosenAmount.get(id);
      const counts = amount !== undefined && !amount.doNotPursue && amount.supersededBy === "";
      const found = problems.get(id)?.[0];
      if (counts && heldIds.has(id)) return [{ id, title: heldTitle(), why: "amount" }];
      if (counts && checks.unconfirmed.has(id)) return [{ id, title: unconfirmedTag(), why: "amount" }];
      return found === undefined ? [] : [{ id, title: found.text, why: found.why }];
    });
  const problemNotes = (id: string): string[] => (problems.get(id) ?? []).map((item) => item.text);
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
            currency: item.currency,
            over: over === undefined || cents(over.amount) <= 0 ? null : formatMoney(over.amount, over.currency),
            billed: item.amount === null ? null : formatMoney(item.amount, item.currency),
            problem: unpriced.some((entry) => currencyOf(entry.id) === item.currency),
          };
        }),
        findings: [
          ...cards.map((card) => ({
            invoice: card.invoice,
            title: card.title,
            // The parts of an amount that has more than one, as the findings table prints them.
            detail: amountRules(findingsByInvoice.get(card.id) ?? [], invoices.get(card.id)?.lines ?? []).length > 1 || splitById.has(card.id) ? rows.find((_row, at) => cards[at]?.id === card.id)?.detail ?? null : null,
            amount: card.dispute,
            why: null,
            notice: [card.oldNotice, ...problemNotes(card.id)].filter((note) => note !== null).join(" ") || null,
          })),
          ...unpriced.map((entry) => ({ invoice: nameOf(entry.id), title: entry.title, detail: null, amount: null, why: entry.why, notice: old.has(entry.id) ? oldInvoiceNotice() : null })),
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
        note: billedNote(billedKnown, totalsMissing),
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
        value: lead === undefined ? "—" : invoices.get(lead.id)?.number ?? lead.invoice,
        unit: "",
        note: lead === undefined ? "None" : largestNote(amountRules(leadFindings, invoices.get(lead.id)?.lines ?? []).flatMap((rule) => (rule === "R3" ? freeTimeLabels(splitById.get(lead.id)) : [ruleLabel(rule)])), lead.dispute, labels.company(lead.id)),
        mono: lead !== undefined,
      },
    ],
    rows,
    totals: currencies.flatMap((currency) => totalRow(
      cards.filter((card) => currencyOf(card.id) === currency).map((card) => ({
        billed: invoices.get(card.id)?.billed ?? null,
        dispute: chosenAmount.get(card.id)?.disputable ?? "0.00",
      })),
      currency,
      remaining,
    )),
    balanceHeader: balanceLabels(remaining).header,
    emptyFindings: emptyFindingsText(checks.unconfirmed.size > 0 || held.length > 0, problems.size > 0, checks.skipped.size > 0),
    checksNote: checks.skipped.size === 0 ? null : checksNote(checks.skipped.size),
    amberNote: rows.some((row) => row.amber) ? amberNote() : null,
    steps: !quantified ? [] : sample ? sampleNextSteps(carrier, input.feeLabel) : nextSteps(carrier, input.feeLabel),
    cards: printedCards,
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
    notAudited: notAudited.map(({ shown }) => shown),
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
      notAudited: notAudited.map(({ item }) => ({ ...item, carrier: labels.shared(item.invoice) && item.file !== true ? item.carrier ?? "" : "" })),
      held,
      unconfirmed: unpriced.filter((entry) => !heldIds.has(entry.id) && entry.why === "amount").map((entry) => entry.id),
      problems,
      notChecked: new Map([...checks.skipped].map(([id, items]) => [id, notCheckedText(items)])),
      nameOf,
      findings: chosen.findings.filter((finding) => {
        const amount = chosenAmount.get(finding.invoiceId);
        if (amount === undefined || amount.doNotPursue || amount.supersededBy !== "" || cents(amount.disputable) <= 0) return false;
        // A free-time finding that is all a math error on a line is listed as the math error it is.
        return finding.rule !== "R3" || !freeTimeIsLineError(findingsByInvoice.get(finding.invoiceId) ?? [], invoices.get(finding.invoiceId)?.lines ?? []);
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
  notAudited: readonly NotAuditedItem[];
  /** Invoices whose amount is held. */
  held: readonly ReportInvoiceAmount[];
  /** Invoices with a finding whose amount could not be confirmed. */
  unconfirmed: readonly string[];
  /** Problems found that are in no amount, by invoice. */
  problems: ReadonlyMap<string, readonly Problem[]>;
  /** The "Not checked" note of each invoice with a check that could not run. */
  notChecked: ReadonlyMap<string, string>;
  nameOf: (id: string) => string;
}): string {
  const invoices = new Map(input.invoices.map((invoice) => [invoice.id, invoice]));
  const day0 = new Map(input.day0.invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const day1 = new Map(input.day1.invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const byName = (left: string, right: string) => input.nameOf(left).localeCompare(input.nameOf(right)) || left.localeCompare(right);
  const header = [
    "invoice",
    "carrier",
    "container",
    "check",
    "citation",
    "currency",
    "billed",
    "potential overcharge (day 1)",
    "potential overcharge (day 0)",
    "invoice date",
    "note",
  ];
  const lines = [csvCell(input.coverage), header.join(",")];
  // One row for each invoice, so adding up an amount column counts each amount once. The row holds every check that
  // found something on it and every citation. The carrier and the date tell two invoices with the same number apart.
  type Row = { checks: string[]; citations: string[]; notes: string[] };
  const rows = new Map<string, Row>();
  const add = (id: string, checks: readonly string[], citations: readonly string[], note: string) => {
    const row = rows.get(id) ?? { checks: [], citations: [], notes: [] };
    for (const check of checks) if (!row.checks.includes(check)) row.checks.push(check);
    for (const citation of citations) if (!row.citations.includes(citation)) row.citations.push(citation);
    if (note !== "" && !row.notes.includes(note)) row.notes.push(note);
    rows.set(id, row);
  };
  // Each count's own amount, when that count has one: what that count's total in the PDF adds up. An amount that is
  // unknown, held, not pursued or on a replaced invoice is blank, never 0.00, and so is a count that finds nothing.
  const counted = (amount: ReportInvoiceAmount | undefined): string =>
    amount === undefined || amount.doNotPursue || amount.supersededBy !== "" || (amount.held ?? []).length > 0 || cents(amount.disputable) <= 0 ? "" : amount.disputable;
  const ordered = [...input.findings].sort((left, right) => byName(left.invoiceId, right.invoiceId) || left.rule.localeCompare(right.rule));
  for (const finding of ordered) {
    const stored1 = day1.get(finding.invoiceId);
    if (stored1?.doNotPursue || stored1?.supersededBy) continue;
    add(finding.invoiceId, [ruleLabel(finding.rule)], finding.citations, "");
  }
  // A problem in no amount, an unconfirmed one and a held one: the reason is in the note.
  for (const id of [...input.problems.keys()].sort(byName)) {
    for (const problem of input.problems.get(id) ?? []) add(id, problem.rules.map(ruleLabel), [], problem.text);
  }
  for (const id of input.unconfirmed) add(id, ["Amount unconfirmed"], [], unconfirmedTag());
  for (const item of input.held) add(item.invoiceId, ["Amount held"], [], (item.held ?? []).join(" "));
  // A check that could not run on an invoice in the file is said in its row.
  for (const [id, row] of rows) {
    const skipped = input.notChecked.get(id) ?? "";
    if (skipped !== "") row.notes.push(skipped);
  }
  for (const [id, row] of rows) {
    const invoice = invoices.get(id);
    const cells = [
      invoice?.number ?? "", invoice?.carrier ?? "", invoice?.container ?? "", row.checks.join("; "), row.citations.join("; "), invoice?.currency ?? "",
      invoice?.billed ?? notShown(), counted(day1.get(id)), counted(day0.get(id)), invoice?.invoiceDate ?? "", row.notes.join(" · "),
    ];
    lines.push(cells.map(csvCell).join(","));
  }
  // Not audited rows have no amounts: blank, never 0.00. A file is named in the invoice column as "File: <name>".
  for (const item of input.notAudited) {
    lines.push([notAuditedLabel(item), item.carrier ?? "", "", NOT_AUDITED_TITLE, "", "", "", "", "", "", `Reason recorded: ${item.reason}`].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export type Problem = {
  why: "limit" | "days" | "other";
  rules: readonly string[];
  text: string;
  /** True when the other count has an amount for it. */
  counted: boolean;
};

/**
 * Problems the checks found that are in no amount of this report: past a time limit, found only when free days are
 * counted the other way, or on an invoice that is not pursued or was replaced. None of them is "No findings".
 */
function problemsOf(at: {
  input: { day0: ConventionSource; day1: ConventionSource; invoices: readonly SourceInvoice[] };
  chosen: ConventionSource;
  other: ConventionSource;
  chosenAmount: ReadonlyMap<string, ReportInvoiceAmount>;
  otherAmount: ReadonlyMap<string, ReportInvoiceAmount>;
  currencyOf: (id: string) => string;
}): Map<string, Problem[]> {
  const kept = new Set([...at.chosen.findings, ...at.other.findings]);
  const found = byInvoice([...at.input.day0.findings, ...at.input.day1.findings]);
  const chosenOpen = byInvoice(at.chosen.findings);
  const otherOpen = byInvoice(at.other.findings);
  const problems = new Map<string, Problem[]>();
  const rulesOf = (findings: readonly ReportFindingSource[]) => [...new Set(findings.map((finding) => finding.rule))].sort();
  for (const { id } of at.input.invoices) {
    const all = found.get(id) ?? [];
    const amount = at.chosenAmount.get(id);
    if (all.length === 0 || amount === undefined) continue;
    if (amount.doNotPursue || amount.supersededBy !== "") {
      const rules = rulesOf(all);
      problems.set(id, [{ why: "other", rules, text: `${problemText(rules)}.`, counted: false }]);
      continue;
    }
    const list: Problem[] = [];
    const left = all.filter((finding) => !kept.has(finding));
    if (left.length > 0) {
      const limits = left.map((finding) => finding.timeLimit);
      const reason: LimitReason = limits.every((limit) => limit === "expired") ? "passed" : limits.every((limit) => limit === "expired" || limit === "straddles") ? "part" : "unknown";
      list.push({ why: "limit", rules: rulesOf(left), text: limitText(rulesOf(left), reason), counted: false });
    }
    const rest = otherOpen.get(id) ?? [];
    const value = at.otherAmount.get(id)?.disputable ?? "0.00";
    const counted = cents(value) > 0;
    const onlyOther = counted || (rest.length > 0 && (chosenOpen.get(id) ?? []).length === 0);
    if (onlyOther && cents(amount.disputable) === 0 && (amount.held ?? []).length === 0) {
      list.push({ why: "days", rules: rulesOf(rest), text: dayCountText(rulesOf(rest), counted ? formatMoney(value, at.currencyOf(id)) : null), counted });
    }
    if (list.length > 0) problems.set(id, list);
  }
  return problems;
}

function countOf(problems: ReadonlyMap<string, readonly Problem[]>, why: Problem["why"]): number {
  return [...problems.values()].filter((list) => list.some((item) => item.why === why)).length;
}

function byInvoice(findings: readonly ReportFindingSource[]): Map<string, ReportFindingSource[]> {
  const map = new Map<string, ReportFindingSource[]>();
  for (const finding of findings) map.set(finding.invoiceId, [...(map.get(finding.invoiceId) ?? []), finding]);
  return map;
}

/**
 * How the report names each invoice: its number, with the company when another invoice in the report has the same one,
 * and the date too when the company is also the same.
 */
export function invoiceLabels(invoices: readonly Pick<SourceInvoice, "id" | "number" | "carrier" | "invoiceDate" | "partyId">[], notAudited: readonly NotAuditedItem[] = []) {
  const entries = [
    ...invoices.map((invoice) => ({ of: invoice as unknown, number: invoice.number, carrier: invoice.carrier, date: invoice.invoiceDate })),
    ...notAudited.flatMap((item) => (item.file === true ? [] : [{ of: item as unknown, number: item.invoice, carrier: item.carrier ?? "", date: item.invoiceDate ?? null }])),
  ];
  const label = new Map<unknown, string>();
  const company = new Map<unknown, string>();
  for (const entry of entries) {
    const same = entries.filter((item) => item.number === entry.number);
    if (same.length === 1) {
      label.set(entry.of, entry.number);
      continue;
    }
    const sameCompany = same.filter((item) => item.carrier === entry.carrier);
    const sameDate = sameCompany.filter((item) => item.date === entry.date);
    const words = [
      entry.carrier === "" ? "company not recorded" : entry.carrier,
      ...(sameCompany.length > 1 ? [entry.date ?? "no date"] : []),
      ...(sameDate.length > 1 ? [`${sameDate.indexOf(entry) + 1} of ${sameDate.length}`] : []),
    ].join(", ");
    company.set(entry.of, words);
    label.set(entry.of, `${entry.number} (${words})`);
  }
  const byId = new Map(invoices.map((invoice) => [invoice.id, label.get(invoice) ?? invoice.number]));
  return {
    byId,
    /** The words after a shared number. Null for a number only one invoice has. */
    company: (id: string): string | null => company.get(invoices.find((invoice) => invoice.id === id)) ?? null,
    shared: (number: string): boolean => entries.filter((entry) => entry.number === number).length > 1,
    notAudited: (item: NotAuditedItem): string => label.get(item) ?? item.invoice,
    /** The invoice with this number that replaced another: the same company's, when the number is shared. */
    replacement: (invoice: Pick<SourceInvoice, "id" | "partyId">, number: string): string => {
      const same = invoices.filter((item) => item.number === number && item.id !== invoice.id && item.partyId === invoice.partyId);
      return same.length === 1 ? byId.get(same[0]?.id ?? "") ?? number : number;
    },
  };
}

/**
 * Finds the invoices a duplicate-billing finding names. Each day of the finding stores the id of the earlier invoice that
 * billed it, so an invoice is matched by that id and never by its printed number alone: two earlier invoices of one
 * company can print the same number. One the days do not name (a second invoice that billed the same day) is matched by
 * the days it billed. No invoice is ever used for two of the finding's earlier invoices.
 */
function earlierFor(source: SourceInvoice, invoices: readonly SourceInvoice[], nameOf: (id: string) => string): EarlierLookup {
  return (finding, notes) => {
    const days = (finding.dayAmounts ?? []).flatMap((day) => (day.earlier_invoice_id === undefined ? [] : [{ day: day.day, id: day.earlier_invoice_id }]));
    const others = invoices.filter((item) => item.id !== source.id);
    const bills = (item: SourceInvoice, note: (typeof notes)[number]) =>
      note.ranges.every((range) => item.lines.some((line) => line.container === note.container && line.chargedFrom === range.from && line.chargedTo === range.to));
    const covers = (id: string, note: (typeof notes)[number]) => days.some((day) => day.id === id && note.ranges.some((range) => range.from <= day.day && day.day <= range.to));
    const used = new Set<string>();
    const found = notes.map((note) => {
      const open = others.filter((item) => item.number === note.number && !used.has(item.id));
      const stored = open.filter((item) => covers(item.id, note));
      const same = open.filter((item) => item.partyId === source.partyId && item.currency === source.currency);
      const match = stored.find((item) => bills(item, note)) ?? stored[0] ?? same.find((item) => bills(item, note)) ?? (same.length === 1 ? same[0] : undefined);
      if (match !== undefined) used.add(match.id);
      return match === undefined ? { id: null, label: note.number } : { id: match.id, label: nameOf(match.id) };
    });
    const known = new Set(others.map((item) => item.id));
    return { invoices: found, byDay: new Map(days.flatMap((day) => (known.has(day.id) ? [[day.day, nameOf(day.id)] as const] : []))) };
  };
}

/** The earlier invoice's lines that bill the same container on the same days. */
function sharedLines(earlier: SourceInvoice, lines: readonly ReportLine[]): ReportLine[] {
  return earlier.lines.filter((line) => lines.some((other) => line.container === other.container && line.charge === other.charge && line.chargedFrom <= other.chargedTo && line.chargedTo >= other.chargedFrom));
}

/** The pages to show: those the finding cites and those of its charge lines, or the first page when neither is known. */
function pagesOf(cited: readonly number[], lines: readonly ReportLine[]): number[] {
  const pages = [...new Set([...cited, ...lines.flatMap((line) => (typeof line.page === "number" ? [line.page] : []))])].sort((left, right) => left - right);
  return pages.length > 0 ? pages : [1];
}

/** One currency's total row: what was billed on the invoices with findings, less what was found. */
function totalRow(rows: readonly { billed: string | null; dispute: string }[], currency: string, remaining: boolean): ReportBuild["totals"] {
  const dispute = sumAmounts(rows.map((row) => row.dispute));
  if (dispute === null) return [];
  const money = (value: string) => formatMoney(value, currency);
  const known = rows.flatMap((row) => (row.billed === null ? [] : [row.billed]));
  const billed = known.length < rows.length ? null : sumAmounts(known);
  const correct = billed === null ? null : minusAmount(rawAmount(billed), rawAmount(dispute));
  if (billed === null || correct === null) return [{ label: unknownTotalLabel(), billed: notShown(), correct: notShown(), dispute: money(dispute) }];
  return [{ label: findingsTotalLabel(money(billed), money(correct), remaining), billed: money(billed), correct: money(correct), dispute: money(dispute) }];
}

/** US dollars first, then the other currencies by code. */
function byCurrency(left: string, right: string): number {
  if (left === right) return 0;
  if (left === "USD") return -1;
  if (right === "USD") return 1;
  return left < right ? -1 : 1;
}

/** What was billed in each currency. Null when any invoice in it has no known total: a sum without it would be too low. */
function billedByCurrency(invoices: readonly SourceInvoice[]): { currency: string; amount: string | null }[] {
  return [...new Set(invoices.map((invoice) => invoice.currency))].sort(byCurrency).map((currency) => {
    const billed = invoices.filter((invoice) => invoice.currency === currency).map((invoice) => invoice.billed);
    const known = billed.filter((amount) => amount !== null);
    const sum = known.length < billed.length ? null : sumAmounts(known);
    return { currency, amount: sum === null ? null : rawAmount(sum) };
  });
}

/** Each currency's total above zero, or one zero in the currency billed. */
function printedTotals(totals: readonly Money[], billed: readonly { currency: string }[]): string[] {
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

function scopeOf(at: {
  invoices: readonly SourceInvoice[];
  chosen: ReadonlyMap<string, ReportInvoiceAmount>;
  cards: readonly { id: string; number: string }[];
  checks: {
    skipped: ReadonlyMap<string, readonly { rule: CheckRule; reason: string }[]>;
    unconfirmed: ReadonlySet<string>;
    printed: ReadonlySet<string>;
  };
  old: ReadonlySet<string>;
  problems: ReadonlyMap<string, readonly Problem[]>;
  nameOf: (id: string) => string;
  replacement: (invoice: SourceInvoice, number: string) => string;
}): ReportBuild["scope"] {
  const { chosen, checks, old } = at;
  const cardOf = new Map(at.cards.map((card) => [card.id, card.number]));
  return at.invoices.map((invoice) => {
    const amount = chosen.get(invoice.id);
    const card = cardOf.get(invoice.id);
    const notChecked = checks.skipped.get(invoice.id) ?? [];
    const reasons = amount?.held ?? [];
    const problems = at.problems.get(invoice.id) ?? [];
    // An issue whose amount is held, not established or not pursued: named, never counted.
    const found = [
      ...(reasons.length > 0 ? [heldText(reasons)] : checks.unconfirmed.has(invoice.id) ? [unconfirmedTag()] : []),
      ...problems.map((problem) => problem.text),
    ];
    const notes = [
      ...found,
      // A problem with an amount says this next to its finding. One without a finding of its own says it here.
      ...(card === undefined && old.has(invoice.id) && found.length > 0 ? [oldInvoiceNotice()] : []),
      ...(notChecked.length === 0 ? [] : [notCheckedText(notChecked)]),
    ];
    const note = notes.length === 0 ? null : notes.join(" · ");
    // Which free time the check used, when it was the invoice's own. It is not a reason to drop "No findings".
    const basis = checks.printed.has(invoice.id) ? ` · ${printedBasisNote()}` : "";
    const row = (result: string, tag: boolean) => ({
      invoice: at.nameOf(invoice.id),
      date: invoice.invoiceDate ?? "",
      billed: invoice.billed === null ? notShown() : formatMoney(invoice.billed, invoice.currency),
      result: `${result}${basis}`,
      tag,
    });
    // A check that could not run is said on every row, whatever else the row says.
    const withProblems = (tag: string) => [tag, ...problems.map((problem) => problem.text), ...(notChecked.length === 0 ? [] : [notCheckedText(notChecked)])].join(" · ");
    if (amount?.doNotPursue) return row(withProblems(doNotPursueTag()), true);
    if (amount?.supersededBy) return row(withProblems(supersededTag(at.replacement(invoice, amount.supersededBy))), true);
    if (card !== undefined) return row(note === null ? findingResult(card) : `${findingResult(card)} · ${note}`, false);
    // "No findings" only when every check that applies ran and none identified an issue.
    if (amount !== undefined && cents(amount.disputable) === 0) return row(note ?? noFindingsTag(), true);
    return row(note === null ? noAmountTag() : `${noAmountTag()} · ${note}`, true);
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
  const ids = new Set<string>();
  for (const item of outcomes) {
    const rule = CHECKS.find((check) => check === item.rule);
    if (rule === undefined) continue;
    ids.add(item.invoiceId);
    // A check that found an amount and could not claim it, because no printed total limits it, did run.
    const unclaimed = item.outcome === "not_evaluable" && (item.missing === NO_PRINTED_TOTAL || item.missing === CAP_UNAVAILABLE);
    const notRun = !unclaimed && (item.outcome === "not_evaluable" || (item.outcome === "needs_info" && (rule === "R2" || rule === "R3")));
    if (notRun) {
      const list = skipped.get(item.invoiceId) ?? [];
      if (!list.some((entry) => entry.rule === rule)) list.push({ rule, reason: notCheckedReason(rule, item.outcome, item.missing, item.printed) });
      skipped.set(item.invoiceId, list);
      continue;
    }
    if (item.outcome === "not_applicable") continue;
    if (item.outcome === "needs_info" || unclaimed) unconfirmed.add(item.invoiceId);
    if (rule === "R3" && item.basis === "printed") printed.add(item.invoiceId);
    ranOn.get(rule)?.add(item.invoiceId);
  }
  const ran = CHECKS.filter((rule) => (ranOn.get(rule)?.size ?? 0) > 0);
  const every = ran.every((rule) => [...ids].every((id) => ranOn.get(rule)?.has(id) === true));
  return { ran, every, skipped, unconfirmed, printed };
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

/** A to Z, then AA, AB and so on. */
export function exhibitLetter(index: number): string {
  const last = String.fromCharCode("A".charCodeAt(0) + (index % 26));
  return index < 26 ? last : `${exhibitLetter(Math.floor(index / 26) - 1)}${last}`;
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

/** The "Largest" tile's name for a free-time amount that is partly a higher rate billed after the free days. */
const RATE_LABEL = "Rate";

/** What the tile calls a free-time amount: only the parts with dollars behind them. */
function freeTimeLabels(split: CardCopy["split"] | undefined): string[] {
  if (split === undefined || split === null) return [ruleLabel("R3")];
  const labels = [...(split.free ? [ruleLabel("R3")] : []), ...(split.rate ? [RATE_LABEL] : [])];
  return labels.length === 0 ? [ruleLabel("R4")] : labels;
}

export const NOT_AUDITED_TITLE = "Not audited";
export const NOT_AUDITED_NOTE =
  "We could not read these invoices and files reliably, so we did not audit them. They are not included in the invoice counts, billed totals or potential overcharges in this report, and this report makes no finding about them either way. Their amounts are unknown, not zero.";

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

export function csvInvoiceTotals(csv: string, column: "potential overcharge (day 1)" | "potential overcharge (day 0)"): Map<string, string> {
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
