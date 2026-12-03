import { describe, expect, it } from "vitest";
import { DELIVERY_MESSAGES, parseDelivery } from "./delivery-input";

const TODAY = "2026-12-03";
const base = { channel: "email", recipient: " disputes@line.example ", sentOn: TODAY, reference: " Re: SYN-1008 ", note: "" };

describe("parseDelivery", () => {
  it("trims and keeps a valid record, with no note when it is blank", () => {
    expect(parseDelivery(base, TODAY)).toEqual({
      ok: true,
      delivery: { channel: "email", recipient: "disputes@line.example", sentOn: TODAY, reference: "Re: SYN-1008" },
    });
    expect(parseDelivery({ ...base, note: " Certified " }, TODAY)).toMatchObject({ ok: true, delivery: { note: "Certified" } });
  });

  it("refuses the same things the database refuses, with the same message", () => {
    const refused = (values: Partial<typeof base>) => parseDelivery({ ...base, ...values }, TODAY);
    expect(refused({ channel: "fax" })).toEqual({ ok: false, message: DELIVERY_MESSAGES.channel });
    expect(refused({ recipient: "  " })).toEqual({ ok: false, message: DELIVERY_MESSAGES.recipient });
    expect(refused({ reference: "" })).toEqual({ ok: false, message: DELIVERY_MESSAGES.reference });
    expect(refused({ sentOn: "2026-12-04" })).toEqual({ ok: false, message: DELIVERY_MESSAGES.future });
    for (const sentOn of ["", "12/03/2026", "2026-02-30", "2026-13-01"]) {
      expect(refused({ sentOn })).toEqual({ ok: false, message: DELIVERY_MESSAGES.sentOn });
    }
    expect(refused({ note: "x".repeat(2001) })).toEqual({ ok: false, message: DELIVERY_MESSAGES.note });
  });

  it("allows today and earlier days", () => {
    expect(parseDelivery({ ...base, sentOn: "2024-02-29" }, TODAY).ok).toBe(true);
  });
});
