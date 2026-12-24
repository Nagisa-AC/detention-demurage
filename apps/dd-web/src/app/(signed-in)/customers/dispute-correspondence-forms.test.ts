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

function choose(view: HTMLElement, name: string): void {
  const input = view.querySelector<HTMLInputElement>('input[type="file"]');
  const bytes = new TextEncoder().encode("Subject: x\r\n\r\nHello");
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
