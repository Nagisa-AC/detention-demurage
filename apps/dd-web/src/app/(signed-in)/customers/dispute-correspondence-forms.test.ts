// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
const refuse = vi.hoisted(() => async () => ({ message: "" }));
vi.mock("./dispute-package-actions", () => ({
  addNoticeRecipientAction: refuse,
  finishFollowUpAction: refuse,
  resolveBounceAction: refuse,
  resolveNoticeAction: refuse,
  sendUpdateNoticeAction: refuse,
  setFollowUpAction: refuse,
}));
const updates = vi.hoisted(() => ({ preview: vi.fn(), change: vi.fn() }));
vi.mock("./dispute-update-actions", () => ({ previewUpdateAction: updates.preview, changeUpdateAction: updates.change }));
const { CustomerUpdateForms } = await import("./dispute-update-forms");
const { RecordCorrespondenceForm } = await import("./dispute-correspondence-forms");
const { UNKNOWN } = await import("./use-file-upload");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONFIRM = "/api/dispute-correspondence/confirm";
const DUPLICATE = { id: "r-1", kind: "carrier_reply", receivedOn: "2026-12-21", from: "claims@line.test", subject: "RE: SL-1", summary: "They will answer in 30 days.", by: "Ada", at: "2026-12-21T15:00:00Z" };

let root: Root | null = null;
let host: HTMLElement | null = null;
/** What the confirm route does next, and every body it was sent. */
let answer: () => Promise<Response>;
let confirms: Record<string, unknown>[] = [];

const reply = (status: number, body: unknown) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

beforeEach(() => {
  updates.preview.mockReset();
  updates.change.mockReset();
  confirms = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/representation-files") return new Response(JSON.stringify({ url: "https://bucket.test/incoming/x", uploadId: "u-1" }));
    if (url === CONFIRM) {
      confirms.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return answer();
    }
    return new Response(null, { status: 200 });
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

function render(): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(RecordCorrespondenceForm, { customerId: "c-1", packageId: "p-1", sends: [] })));
  choose(host, "mail.eml");
  return host;
}

function choose(view: HTMLElement, name: string, content = "X-Other: x\r\n\r\nHello"): void {
  const input = view.querySelector<HTMLInputElement>('input[type="file"]');
  const bytes = new TextEncoder().encode(content);
  const file = Object.assign(new File([bytes], name), { arrayBuffer: async () => bytes.buffer });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  act(() => {
    input?.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submit(view: HTMLElement): Promise<string> {
  await act(async () => {
    view.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  for (let i = 0; i < 50 && view.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled !== false; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  return view.textContent ?? "";
}

describe("recording an email that came back (D3a-4a)", () => {
  it("a lost or empty confirmation says the result is unknown, never that it was not accepted", async () => {
    const view = render();
    const lost: (() => Promise<Response>)[] = [() => Promise.reject(new TypeError("Failed to fetch")), reply(500, "<html>error</html>"), reply(504, ""), reply(200, "")];
    for (const next of lost) {
      answer = next;
      const text = await submit(view);
      expect(text).toContain(UNKNOWN);
      expect(text).not.toMatch(/not accepted/i);
    }
    expect(UNKNOWN).toBe("We don't know whether this was recorded. Reload this page and check before trying again.");
    expect(confirms).toHaveLength(4);
  });

  it("a refusal the server explained is shown as it is", async () => {
    answer = reply(422, { error: "Choose what came back." });
    expect(await submit(render())).toContain("Choose what came back.");
  });

  it("an email already on the dispute with other details shows that record, and sends second only once staff check it", async () => {
    const view = render();
    answer = reply(409, { error: "This saved email is already on this dispute with other details. Nothing was recorded.", duplicate: DUPLICATE });
    const text = await submit(view);
    expect(confirms[0]?.second).toBe(false);
    expect(text).toContain("Nothing was recorded.");
    expect(text).toContain("On file: Carrier's reply, arrived Dec 21, 2026, recorded by Ada. RE: SL-1: They will answer in 30 days.");
    // Another file is another email: the confirmation goes away with the record it was about.
    choose(view, "other.eml");
    expect(view.querySelector('[name="second"]')).toBeNull();
    await submit(view);
    expect(confirms[1]?.second).toBe(false);
    act(() => view.querySelector<HTMLInputElement>('[name="second"]')?.click());
    answer = reply(200, { accepted: true, id: "r-2", message: "Recorded." });
    expect(await submit(view)).toContain("Recorded.");
    expect(confirms[2]?.second).toBe(true);
  });
});

const PREVIEW = {
  view: { day: "Dec 24, 2026", corrected: null, lines: [{ label: null, text: "They will answer in 30 days.", mail: null, after: "" }] },
  notify: true,
  recipients: [{ portalUserId: "u-1", email: "cfo@importer.test" }],
  email: { subject: "An update on your dispute", text: "See it in the portal." },
  problem: null,
  token: "token-1",
};

const named = (view: HTMLElement, name: string) => view.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);

function type(view: HTMLElement, name: string, value: string): void {
  const input = named(view, name);
  if (input === null) throw new Error(`no ${name}`);
  act(() => {
    // As a person typing: React hears about it too.
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const click = (view: HTMLElement, label: string) => act(() => [...view.querySelectorAll("button")].find((b) => b.textContent === label)?.click());
const buttons = (view: HTMLElement) => [...view.querySelectorAll("button")].filter((b) => b.closest("[hidden]") === null).map((b) => b.textContent);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

describe("also telling the customer", () => {
  it("the box starts unticked, and unticking it clears the fields and sends none of them", async () => {
    const view = render();
    expect(named(view, "tellCustomer")).toHaveProperty("checked", false);
    expect(named(view, "customerUpdate")).toBeNull();
    act(() => named(view, "tellCustomer")?.click());
    type(view, "customerUpdate", "bounce");
    type(view, "customerAction", "not sure");
    act(() => named(view, "tellCustomer")?.click());
    expect(named(view, "customerUpdate")).toBeNull();
    answer = reply(200, { accepted: true, message: "Recorded." });
    expect(buttons(view)).toEqual(["Record email"]);
    await submit(view);
    expect(updates.preview).not.toHaveBeenCalled();
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatchObject({ tellCustomer: false });
    for (const name of ["customerUpdate", "customerAction", "customerDueOn", "confirmation"]) expect(confirms[0]).not.toHaveProperty(name);
    act(() => named(view, "tellCustomer")?.click());
    expect(named(view, "customerUpdate")?.value).toBe("");
  });

  it("the preview comes first and sends nothing; Back keeps everything typed; an edit needs a new preview; a double click records once", async () => {
    updates.preview.mockResolvedValue({ ok: true, preview: PREVIEW });
    const view = render();
    type(view, "summary", "Staff summary.");
    act(() => named(view, "tellCustomer")?.click());
    type(view, "customerUpdate", "They will answer in 30 days.");
    expect(buttons(view)).toEqual(["Review update"]);
    let text = await submit(view);
    for (const shown of ["cfo@importer.test", "An update on your dispute", "See it in the portal.", "Nothing has been saved or sent yet."]) expect(text).toContain(shown);
    // The preview is asked for with the customer's fields only.
    expect(JSON.stringify(updates.preview.mock.calls)).not.toContain("Staff summary.");
    expect(confirms).toHaveLength(0);
    expect(buttons(view)).toEqual(["Back", "Record and send to customer"]);
    click(view, "Back");
    expect(buttons(view)).toEqual(["Review update"]);
    expect([named(view, "summary")?.value, named(view, "customerUpdate")?.value]).toEqual(["Staff summary.", "They will answer in 30 days."]);
    // Changed words end a preview, also one still on the page.
    await submit(view);
    type(view, "customerUpdate", "They will answer in 45 days.");
    expect(buttons(view)).toEqual(["Review update"]);
    await submit(view);
    expect(updates.preview).toHaveBeenCalledTimes(3);
    // The approvers changed: the new list, and it asks again.
    answer = reply(409, { error: "Check it again.", preview: { ...PREVIEW, recipients: [{ portalUserId: "u-2", email: "new@importer.test" }], token: "token-2" } });
    text = await submit(view);
    expect(text).toContain("new@importer.test");
    expect(text).not.toContain("cfo@importer.test");
    expect(confirms[0]).toMatchObject({ tellCustomer: true, customerUpdate: "They will answer in 45 days.", confirmation: "token-1" });
    answer = reply(200, { accepted: true, message: "Recorded. Told." });
    const form = view.querySelector("form");
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(confirms).toHaveLength(2);
    expect(confirms[1]).toMatchObject({ confirmation: "token-2" });
    expect(named(view, "tellCustomer")).toHaveProperty("checked", false);
  });

  it("no active approver is said plainly", async () => {
    updates.preview.mockResolvedValue({ ok: true, preview: { ...PREVIEW, recipients: [], email: null } });
    const view = render();
    act(() => named(view, "tellCustomer")?.click());
    type(view, "customerUpdate", "They will answer in 30 days.");
    expect(await submit(view)).toContain("this customer has no active approver");
  });
});

describe("filling the form from the saved email", () => {
  const eml = (from: string, subject: string, day: string) => `From: ${from}\r\nSubject: ${subject}\r\nDate: ${day} Dec 2026 15:00:00 +0000\r\n\r\n<b>Hello</b>`;
  const values = (view: HTMLElement) => ["from", "subject", "receivedOn"].map((name) => named(view, name)?.value);

  it("fills empty fields, refreshes them for another file, and never touches what staff typed", async () => {
    const view = render();
    await settle();
    expect(values(view)).toEqual(["", "", ""]);
    choose(view, "a.eml", eml("Claims <claims@line.test>", "RE: SL-1", "21"));
    await settle();
    expect(values(view)).toEqual(["claims@line.test", "RE: SL-1", "2026-12-21"]);
    type(view, "subject", "My own subject");
    choose(view, "b.eml", eml("desk@line.test", "<img src=x onerror=alert(1)>", "22"));
    await settle();
    expect(values(view)).toEqual(["desk@line.test", "My own subject", "2026-12-22"]);
    // Unreadable in the next file: the last file's value goes, the typed one stays.
    choose(view, "c.eml", "X-Other: 1\r\n\r\n");
    await settle();
    expect(values(view)).toEqual(["", "My own subject", ""]);
    expect(view.querySelector("img")).toBeNull();
  });

  it("suggests Bounce for a delivery failure report, and leaves the choice to staff", async () => {
    const view = render();
    const report = 'Content-Type: multipart/report; report-type=delivery-status; boundary="b"\r\n\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\nReporting-MTA: dns; x\r\n\r\nAction: failed\r\nStatus: 5.1.1\r\n--b--';
    choose(view, "dsn.eml", report);
    await settle();
    expect(view.textContent).toContain('choose "Bounce"');
    expect(view.querySelector<HTMLSelectElement>('[name="kind"]')?.value).toBe("");
    choose(view, "a.eml", eml("claims@line.test", "RE", "21"));
    await settle();
    expect(view.textContent).not.toContain('choose "Bounce"');
  });
});

describe("changing the customer update of a recorded email", () => {
  const NOW = { update: "Old words.", action: "Send the form.", dueOn: "2027-02-01" };
  function open(over: object): HTMLElement {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root?.render(createElement(CustomerUpdateForms, { customerId: "c-1", invoiceId: "i-1", packageId: "p-1", correspondenceId: "m-1", version: 1, current: NOW, untold: false, delivered: false, ...over })));
    return host;
  }
  const boxes = (view: HTMLElement) => [...view.querySelectorAll<HTMLInputElement>('[name="notify"]')].map((box) => box.checked);

  it("telling the approvers: on for a new update, for a changed request or due date, for someone never told, and for a withdrawal of something delivered", () => {
    expect(boxes(open({ current: null }))).toEqual([true]);
    act(() => root?.unmount());
    expect(boxes(open({ untold: true, delivered: true }))).toEqual([true, true]);
    act(() => root?.unmount());
    const view = open({});
    expect(boxes(view)).toEqual([false, false]);
    type(view, "customerUpdate", "Better words.");
    expect(boxes(view)).toEqual([false, false]);
    type(view, "customerDueOn", "2027-02-02");
    expect(boxes(view)).toEqual([true, false]);
    type(view, "customerDueOn", "2027-02-01");
    type(view, "customerAction", "Send the other form.");
    expect(boxes(view)).toEqual([true, false]);
    // Once staff chose, their choice stands.
    act(() => view.querySelector<HTMLInputElement>('[name="notify"]')?.click());
    type(view, "customerAction", "Send a third form.");
    expect(boxes(view)).toEqual([false, false]);
  });

  it("asks for a staff reason except on a new update, previews first, and never puts the reason in the preview", async () => {
    expect(named(open({ current: null }), "reason")).toBeNull();
    act(() => root?.unmount());
    const view = open({});
    expect(view.textContent).toContain("cannot recall an email that was already delivered");
    updates.preview.mockResolvedValue({ ok: true, preview: { ...PREVIEW, notify: false, recipients: [], email: null } });
    updates.change.mockResolvedValue({ ok: true, message: "Corrected. Nobody was emailed." });
    type(view, "customerUpdate", "Better words.");
    type(view, "reason", "Secret reason.");
    await submit(view);
    expect(JSON.stringify(updates.preview.mock.calls)).not.toContain("Secret reason.");
    expect(updates.change).not.toHaveBeenCalled();
    expect(await submit(view)).toContain("Corrected. Nobody was emailed.");
    expect(updates.change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "corrected", version: 1, notify: false, wording: { ...NOW, update: "Better words." } }), "token-1", "Secret reason.", "i-1");
  });
});
