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
  act(() => root?.render(createElement(PrepareForm, { customerId: "c", invoiceId: "i", versionId: "v", related: [], afterDecline: false, printedTimeFrame: '"30 days from the invoice date"', invoiceUndated: false, ...over })));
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
      "Choose", "Printed on the invoice, still open", "Sources disagree, resolved", "No deadline found", "Passed: prepare a late request",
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
