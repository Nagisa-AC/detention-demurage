// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Every mocked action refuses unless a test says otherwise, and records the FormData it was sent. */
const calls = vi.hoisted(() => ({ sent: [] as FormData[], reply: { message: "Refused for the test." } as Record<string, unknown> }));
const refuse = vi.hoisted(() => async (_previous: unknown, formData: FormData) => {
  calls.sent.push(formData);
  return { problems: [], queued: false, ...calls.reply };
});

vi.mock("./finding-status-actions", () => ({
  approveFindingAction: refuse,
  dropFindingAction: refuse,
  reauthorizeAction: refuse,
  recordDeliveryAction: refuse,
  recordMoneyAction: refuse,
  recordReplyAction: refuse,
  reverseEntryAction: refuse,
  validateFindingAction: refuse,
}));
vi.mock("../firm/save-firm", () => ({ saveFirm: refuse }));
vi.mock("./trip-actions", () => ({ addEvent: refuse, addUrlEvidence: refuse }));
vi.mock("./save-real-documents", () => ({ saveRealDocuments: refuse }));
vi.mock("./save-settings", () => ({ saveSettings: refuse }));
vi.mock("./unpaid-action", () => ({ saveUnpaidAction: refuse }));

const {
  ApproveFindingForm,
  DeliveryRecordForm,
  DropFindingForm,
  ReauthorizeForm,
  RecordMoneyForm,
  RecordReplyForm,
  ReverseEntryForm,
} = await import("./finding-status-forms");
const { FirmForm } = await import("../firm/firm-form");
const { AddEventForm, AddUrlForm } = await import("./trip-forms");
const { RealDocumentsForm } = await import("./real-documents-form");
const { SettingsForm } = await import("./settings-form");
const { UnpaidForm } = await import("./findings-table");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CUSTOMER = "1dd5e894-bac7-4ade-8d11-e60da1290c83";
const STATUS = "2dd5e894-bac7-4ade-8d11-e60da1290c83";
const RUN = "3dd5e894-bac7-4ade-8d11-e60da1290c83";
const SEND = "4dd5e894-bac7-4ade-8d11-e60da1290c83";
const ids = { customerId: CUSTOMER, findingStatusId: STATUS };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  calls.sent.length = 0;
  calls.reply = { message: "Refused for the test." };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(node: ReactNode): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(node));
  return host;
}

function field(view: HTMLElement, name: string): HTMLInputElement | HTMLSelectElement {
  const found = view.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]:not([type="hidden"]):not([type="radio"])`);
  if (found === null) throw new Error(`Missing field ${name}`);
  return found;
}

/** Types or chooses a value the way a browser does, so React's controlled fields see it too. */
function fill(view: HTMLElement, values: Record<string, string>): void {
  act(() => {
    for (const [name, value] of Object.entries(values)) {
      const element = field(view, name);
      const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    }
  });
}

function valuesOf(view: HTMLElement, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, field(view, name).value]));
}

async function submit(view: HTMLElement, label?: string): Promise<void> {
  const buttons = [...view.querySelectorAll<HTMLButtonElement>('button[type="submit"]')];
  const button = label === undefined ? buttons[0] : buttons.find((item) => item.textContent?.includes(label));
  if (button === undefined) throw new Error(`Missing submit button ${label ?? ""}`);
  await act(async () => {
    button.click();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Fills every field, submits, and checks the refusal shows with every field as typed and one call sent. */
async function keepsAfterRefusal(node: ReactNode, values: Record<string, string>, label?: string): Promise<HTMLElement> {
  const view = render(node);
  fill(view, values);
  await submit(view, label);
  expect(view.textContent).toContain("Refused for the test.");
  expect(valuesOf(view, Object.keys(values))).toEqual(values);
  expect(calls.sent).toHaveLength(1);
  for (const [name, value] of Object.entries(values)) expect(calls.sent[0]?.get(name)).toBe(value);
  return view;
}

describe("finding status forms keep what staff typed after a refusal", () => {
  it("approve keeps the convention, the source and the reference, and sends the chosen convention", async () => {
    const view = await keepsAfterRefusal(
      createElement(ApproveFindingForm, {
        ...ids,
        runId: RUN,
        choices: [
          { convention: "day0", amount: "350.00", currency: "USD" },
          { convention: "day1", amount: "300.00", currency: "USD" },
        ],
      }),
      { source: "customer", reference: "Email from Harbor, May 3" },
    );
    expect(calls.sent[0]?.get("convention")).toBe("day0");
    expect(calls.sent[0]?.get("runId")).toBe(RUN);

    const day1 = view.querySelector<HTMLInputElement>('input[type="radio"][value="day1"]');
    act(() => day1?.click());
    expect(view.textContent).toContain("Approves Day 1: 300.00 USD.");
    await submit(view);
    expect(calls.sent[1]?.get("convention")).toBe("day1");
    expect(calls.sent[1]?.getAll("convention")).toEqual(["day1"]);
    expect(view.querySelector<HTMLInputElement>('input[type="radio"][value="day1"]')?.checked).toBe(true);
    expect(valuesOf(view, ["source", "reference"])).toEqual({ source: "customer", reference: "Email from Harbor, May 3" });
  });

  it("approve shows both amounts, says which convention it approves, and offers only the ones the run has", async () => {
    const both = render(
      createElement(ApproveFindingForm, {
        ...ids,
        runId: RUN,
        choices: [
          { convention: "day1", amount: "300.00", currency: "USD" },
          { convention: "day0", amount: "350.00", currency: "USD" },
        ],
      }),
    );
    expect(both.textContent).toContain("Day 1: 300.00 USD");
    expect(both.textContent).toContain("Day 0: 350.00 USD");
    expect(both.textContent).toContain("Approves Day 1: 300.00 USD.");
    expect(both.textContent).toContain("Approve Day 1 finding");
    act(() => root?.unmount());

    const one = render(
      createElement(ApproveFindingForm, { ...ids, runId: RUN, choices: [{ convention: "day0", amount: "350.00", currency: "USD" }] }),
    );
    expect(one.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(one.textContent).toContain("Approves Day 0: 350.00 USD. Day 1 has no finding in these checks.");
    fill(one, { source: "staff", reference: "Call with Harbor" });
    await submit(one);
    expect(calls.sent[0]?.getAll("convention")).toEqual(["day0"]);
    act(() => root?.unmount());

    const none = render(createElement(ApproveFindingForm, { ...ids, runId: RUN, choices: [] }));
    expect(none.querySelector("form")).toBeNull();
    expect(none.textContent).toContain("These checks have no Day 0 or Day 1 finding to approve.");
  });

  it("re-authorize keeps the source and the reference", async () => {
    await keepsAfterRefusal(createElement(ReauthorizeForm, { ...ids, runId: RUN }), {
      source: "staff",
      reference: "Checked the new amount with Harbor",
    });
  });

  it("drop keeps the reason", async () => {
    await keepsAfterRefusal(createElement(DropFindingForm, ids), { reason: "The carrier credited it already" });
  });

  it("reply keeps the send, the outcome, the amount and the reference", async () => {
    await keepsAfterRefusal(
      createElement(RecordReplyForm, { ...ids, sends: [{ id: SEND, label: "350.00 USD, sent May 3 by Ada" }] }),
      { findingSubmissionId: SEND, outcome: "accepted", agreedAmount: "350.555", replyRef: "Harbor reply 9" },
    );
  });

  it("money received keeps the kind, the amount, the currency and the proof", async () => {
    const view = await keepsAfterRefusal(createElement(RecordMoneyForm, { ...ids, currency: "USD", room: "500.00" }), {
      kind: "credit_issued",
      amount: "600",
      currency: "USD",
      proofRef: "Credit note 88",
    });
    expect(view.textContent).toContain("Up to 500.00 USD is left under the agreed amount.");
  });

  it("reverse opens on request, starts at what is left, and keeps the amount and the reason", async () => {
    const view = render(createElement(ReverseEntryForm, { ...ids, entryId: SEND, left: "200.00", currency: "USD" }));
    expect(view.querySelector("form")).toBeNull();
    const open = view.querySelector<HTMLButtonElement>('button[type="button"]');
    act(() => open?.click());
    expect(field(view, "amount").value).toBe("200.00");
    fill(view, { amount: "250.00", reason: "Carrier took the credit back" });
    await submit(view);
    expect(view.textContent).toContain("Refused for the test.");
    expect(valuesOf(view, ["amount", "reason"])).toEqual({ amount: "250.00", reason: "Carrier took the credit back" });
    expect(calls.sent[0]?.get("entryId")).toBe(SEND);
  });

  it("adding a delivery record opens on request and keeps every field after a refusal", async () => {
    const view = render(
      createElement(DeliveryRecordForm, { ...ids, findingSubmissionId: SEND, defaults: { recipient: "disputes@line.example", sentOn: "2026-12-03" }, today: "2026-12-03" }),
    );
    expect(view.querySelector("form")).toBeNull();
    act(() => view.querySelector<HTMLButtonElement>('button[type="button"]')?.click());
    const values = { channel: "carrier_portal", recipient: "Line portal", sentOn: "2026-11-30", reference: "Ticket 55120", note: "Uploaded the PDF" };
    fill(view, values);
    await submit(view);
    expect(view.textContent).toContain("Refused for the test.");
    expect(valuesOf(view, Object.keys(values))).toEqual(values);
    expect(calls.sent[0]?.get("findingSubmissionId")).toBe(SEND);
    expect(calls.sent[0]?.get("correctsId")).toBeNull();
  });

  it("a correction starts from the record it corrects, names it, and keeps every field after a refusal", async () => {
    const view = render(
      createElement(DeliveryRecordForm, {
        ...ids,
        findingSubmissionId: SEND,
        correctsId: RUN,
        defaults: { channel: "email", recipient: "old@line.example", sentOn: "2026-12-01", reference: "Wrong subject", note: "" },
        today: "2026-12-03",
      }),
    );
    act(() => view.querySelector<HTMLButtonElement>('button[type="button"]')?.click());
    expect(valuesOf(view, ["channel", "recipient", "sentOn", "reference"])).toEqual({
      channel: "email",
      recipient: "old@line.example",
      sentOn: "2026-12-01",
      reference: "Wrong subject",
    });
    const values = { channel: "email", recipient: "disputes@line.example", sentOn: "2026-12-02", reference: "Re: SYN-1008", note: "Fixed" };
    fill(view, values);
    await submit(view);
    expect(valuesOf(view, Object.keys(values))).toEqual(values);
    expect(calls.sent[0]?.get("correctsId")).toBe(RUN);
  });

  it("a chosen recorded reply takes the place of the typed reference, and the field comes back without it", async () => {
    const view = render(createElement(RecordReplyForm, { ...ids, sends: [{ id: SEND, label: "350.00 USD" }], replies: [{ id: RUN, label: "RE: dispute, May 9" }] }));
    fill(view, { findingSubmissionId: SEND, outcome: "rejected", replyRef: "Typed first" });
    fill(view, { correspondenceId: RUN });
    expect(view.querySelector('[name="replyRef"]')).toBeNull();
    await submit(view);
    expect(calls.sent[0]?.get("correspondenceId")).toBe(RUN);
    expect(calls.sent[0]?.get("replyRef")).toBeNull();
    fill(view, { correspondenceId: "" });
    expect((field(view, "replyRef") as HTMLInputElement).required).toBe(true);
    // A success clears the choice, so the field is back for the next reply.
    fill(view, { correspondenceId: RUN });
    calls.reply = { message: "" };
    await submit(view);
    expect(field(view, "correspondenceId").value).toBe("");
    expect(field(view, "replyRef").value).toBe("");
  });

  it("clears the reply form only after a success", async () => {
    calls.reply = { message: "" };
    const view = render(createElement(RecordReplyForm, { ...ids, sends: [{ id: SEND, label: "350.00 USD" }] }));
    fill(view, { findingSubmissionId: SEND, outcome: "rejected", replyRef: "Harbor reply 9" });
    await submit(view);
    expect(valuesOf(view, ["findingSubmissionId", "outcome", "replyRef"])).toEqual({ findingSubmissionId: "", outcome: "", replyRef: "" });
  });
});

describe("the other staff forms that use useActionState keep their fields after a refusal", () => {
  it("firm profile", async () => {
    await keepsAfterRefusal(
      createElement(FirmForm, { firmName: "Old", cityState: "Old", replyTo: "old@example.com", signerName: "Old", signerTitle: "Old" }),
      { firmName: "Tidemark Audit", cityState: "Newark, NJ", replyTo: "audit@example.com", signerName: "Ada", signerTitle: "Partner" },
    );
  });

  it("add event", async () => {
    await keepsAfterRefusal(
      createElement(AddEventForm, {
        customerId: CUSTOMER,
        tripId: "trip-1",
        documents: [{ id: "doc-1", label: "SYN-1006" }],
        evidence: [{ id: "ev-1", label: "Terminal screen" }],
      }),
      {
        eventType: "gate_out",
        occurredOn: "2026-05-03",
        occurredTime: "14:30",
        sourceKind: "invoice_page",
        documentId: "doc-1",
        page: "2",
        evidenceId: "ev-1",
        valueType: "customer_asserted",
        note: "From the gate log",
      },
    );
  });

  it("add link", async () => {
    await keepsAfterRefusal(createElement(AddUrlForm, { customerId: CUSTOMER, tripId: "trip-1" }), {
      url: "https://example.com/terminal",
      capturedOn: "2026-05-03",
      source: "other",
    });
  });

  it("real documents keeps the confirmation ticked", async () => {
    const view = render(createElement(RealDocumentsForm, { customerId: CUSTOMER, accepts: false }));
    const box = view.querySelector<HTMLInputElement>('input[name="confirm"]');
    act(() => box?.click());
    await submit(view);
    expect(view.textContent).toContain("Refused for the test.");
    expect(view.querySelector<HTMLInputElement>('input[name="confirm"]')?.checked).toBe(true);
  });

  it("settings keeps a chosen option on screen, matching the draft it sends", async () => {
    const view = render(createElement(SettingsForm, { customerId: CUSTOMER, configId: "harbor_home", displayName: "Harbor", config: null }));
    const billed = [...view.querySelectorAll<HTMLSelectElement>("select")].find((select) =>
      [...select.options].some((option) => option.value === "nvocc_passthrough"),
    );
    if (billed === undefined) throw new Error("Missing the billed-as choice");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(billed, "nvocc_passthrough");
      billed.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await submit(view, "Save");
    expect(view.textContent).toContain("Refused for the test.");
    expect(billed.value).toBe("nvocc_passthrough");
    expect(JSON.parse(String(calls.sent[0]?.get("draft"))).billedAs).toBe("nvocc_passthrough");
  });

  it("unpaid mark keeps the note and sends the button pressed", async () => {
    await keepsAfterRefusal(
      createElement(UnpaidForm, { customerId: CUSTOMER, invoiceId: "inv-1", number: "SYN-1006", unpaid: false }),
      { note: "Harbor AP said it is still open" },
    );
    expect(calls.sent[0]?.get("intent")).toBe("mark");
  });
});
