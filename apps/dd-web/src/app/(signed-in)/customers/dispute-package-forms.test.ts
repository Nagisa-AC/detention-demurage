// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const posted = vi.hoisted(() => ({ forms: [] as FormData[], ok: false }));
const other = vi.hoisted(() => async () => ({ message: "" }));
vi.mock("./dispute-package-actions", () => ({
  preparePackageAction: async (_previous: unknown, form: FormData) => {
    posted.forms.push(form);
    return { message: "Answered.", ok: posted.ok };
  },
  acknowledgeResendAction: other,
  prepareResendAction: other,
  recordWithdrawalAction: other,
  resendNoticeAction: other,
  selectRecipientAction: other,
  sendPackageAction: other,
  settleSendAction: other,
}));
const { PrepareForm } = await import("./dispute-package-forms");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NO_DATE = "This invoice has no date, so I checked another way that the dispute window has passed";
let root: Root | null = null;
let host: HTMLElement;

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  posted.forms = [];
  posted.ok = false;
});

function show(over: Partial<Parameters<typeof PrepareForm>[0]> = {}): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(PrepareForm, { customerId: "c", invoiceId: "i", versionId: "v", related: [], afterDecline: false, printedTimeFrame: '"30 days from the invoice date"', invoiceUndated: false, earlierLastDay: null, ...over })));
}

const control = (name: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
const names = () => [...host.querySelectorAll<HTMLInputElement>("input:not([type=hidden]), select")].map((item) => item.name);
function choose(value: string): void {
  const select = control("deadlineKind") as HTMLSelectElement;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("preparing a package: the deadline fields", () => {
  it("offers Passed only as a late request, and asks for its facts only then", () => {
    show();
    expect([...(control("deadlineKind") as HTMLSelectElement).options].map((option) => option.label)).toEqual([
      "Choose", "Printed on the invoice, still open", "From the carrier's terms or the carrier, still open", "Sources disagree, resolved", "No deadline found", "Passed: prepare a late request",
    ]);
    expect(names()).toEqual(["deadlineKind", "lastDay", "timeZone", "deadlineNote", "note"]);
    expect(host.textContent).toContain("Prepare for customer approval");
    choose("late_request");
    expect(names()).toEqual(["deadlineKind", "lastDay", "lateSource", "timeZone", "deadlineNote", "lateReason", "note"]);
    for (const name of ["lastDay", "lateSource", "deadlineNote", "lateReason"]) expect(control(name)?.required, name).toBe(true);
    expect([...(control("lateSource") as HTMLSelectElement).options].map((option) => option.label)).toEqual([
      "Choose", "Printed on the invoice", "The carrier's tariff or terms", "The carrier told us", "Another source",
    ]);
    expect(host.textContent).toContain("Prepare late request for approval");
    expect(host.textContent).not.toContain(NO_DATE);
    choose("printed_open");
    expect(names()).toEqual(["deadlineKind", "lastDay", "timeZone", "deadlineNote", "note"]);
  });

  it("asks for the tick and how staff checked only when the invoice has no date", () => {
    show({ invoiceUndated: true });
    expect(host.textContent).not.toContain(NO_DATE);
    choose("late_request");
    expect(host.textContent).toContain(NO_DATE);
    for (const name of ["noInvoiceDate", "noInvoiceDateCheck"]) expect(control(name)?.required, name).toBe(true);
  });

  it("'No deadline found' needs a tick beside the invoice's own words, and nothing extra when it prints none", () => {
    show();
    choose("no_deadline_found");
    expect(control("printedGivesNoDay")?.required).toBe(true);
    expect(host.textContent).toContain("The time frame printed on the invoice does not give a last day.");
    expect(host.textContent).toContain('The invoice prints: "30 days from the invoice date". If the deadline has passed, choose Passed.');
    act(() => root?.unmount());
    host.remove();
    show({ printedTimeFrame: null });
    choose("no_deadline_found");
    expect(control("printedGivesNoDay")).toBeNull();
    choose("late_request");
    expect([...(control("lateSource") as HTMLSelectElement).options].map((option) => option.value)).toEqual(["", "carrier_terms", "carrier_told_us", "other"]);
  });

  it("'No deadline found' has no last day to enter, and after an earlier recorded day asks why that day was wrong", () => {
    show();
    choose("no_deadline_found");
    expect(names()).toEqual(["deadlineKind", "printedGivesNoDay", "deadlineNote", "note"]);
    expect(control("earlierDayReason")).toBeNull();
    act(() => root?.unmount());
    host.remove();
    show({ earlierLastDay: "2025-03-05" });
    choose("no_deadline_found");
    expect(names()).toEqual(["deadlineKind", "printedGivesNoDay", "earlierDayReason", "deadlineNote", "note"]);
    expect(control("earlierDayReason")?.required).toBe(true);
    expect(host.textContent).toContain("Why Mar 5, 2025 was wrong");
    expect(host.textContent).toContain("An earlier package for this invoice recorded that day as the last day to dispute. Staff only.");
    choose("late_request");
    expect(control("earlierDayReason")).toBeNull();
  });

  it("offers an open deadline from the carrier with its source, and 'printed' only when the invoice prints a time frame", () => {
    show();
    choose("carrier_open");
    expect(names()).toEqual(["deadlineKind", "lastDay", "openSource", "timeZone", "deadlineNote", "note"]);
    for (const name of ["lastDay", "openSource", "deadlineNote"]) expect(control(name)?.required, name).toBe(true);
    expect([...(control("openSource") as HTMLSelectElement).options].map((option) => option.label)).toEqual(["Choose", "The carrier's tariff or terms", "The carrier told us"]);
    expect(host.textContent).toContain("Prepare for customer approval");
    act(() => root?.unmount());
    host.remove();
    show({ printedTimeFrame: null });
    expect([...(control("deadlineKind") as HTMLSelectElement).options].map((option) => option.value)).toEqual(["", "carrier_open", "conflicting_resolved", "no_deadline_found", "late_request"]);
  });

  it("empties every deadline field when staff switch the deadline type, and sends nothing typed for another type", async () => {
    show({ invoiceUndated: true });
    const type = (name: string, value: string) => {
      (control(name) as HTMLInputElement).value = value;
    };
    choose("late_request");
    type("lastDay", "2025-03-05");
    type("timeZone", "America/Chicago");
    type("deadlineNote", "Page 2 says 30 days.");
    type("lateReason", "The gate log proves it.");
    type("noInvoiceDateCheck", "The vessel sailed in February.");
    (control("lateSource") as HTMLSelectElement).value = "carrier_terms";
    (control("noInvoiceDate") as HTMLInputElement).checked = true;
    type("note", "Kept: it is not a deadline field.");
    choose("printed_open");
    for (const name of ["lastDay", "timeZone", "deadlineNote"]) expect(control(name)?.value, name).toBe("");
    for (const name of ["lateSource", "lateReason", "noInvoiceDate", "noInvoiceDateCheck"]) expect(control(name), name).toBeNull();
    expect(control("note")?.value).toBe("Kept: it is not a deadline field.");
    // Back to late: its fields start empty again.
    choose("late_request");
    for (const name of ["lastDay", "timeZone", "deadlineNote", "lateReason", "noInvoiceDateCheck", "lateSource"]) expect(control(name)?.value, name).toBe("");
    expect((control("noInvoiceDate") as HTMLInputElement).checked).toBe(false);
    // "No deadline found" after a day was typed posts no day at all.
    type("lastDay", "2025-03-05");
    choose("no_deadline_found");
    await act(async () => void host.querySelector("form")?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true })));
    const sent = posted.forms[0];
    expect(sent?.get("deadlineKind")).toBe("no_deadline_found");
    expect(sent?.get("lastDay")).toBeNull();
    expect(sent?.get("timeZone")).toBeNull();
    expect(sent?.get("deadlineNote")).toBe("");
  });

  it("keeps what staff entered when the server refuses, and starts over after a success", async () => {
    show();
    choose("late_request");
    (control("lateReason") as HTMLInputElement).value = "The gate log proves it.";
    const submit = () => act(async () => void host.querySelector("form")?.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true })));
    await submit();
    expect(posted.forms[0]?.get("deadlineKind")).toBe("late_request");
    expect(posted.forms[0]?.get("lateReason")).toBe("The gate log proves it.");
    expect(control("lateReason")?.value).toBe("The gate log proves it.");
    posted.ok = true;
    await submit();
    expect((control("deadlineKind") as HTMLSelectElement).value).toBe("");
    expect(control("lateReason")).toBeNull();
  });
});
