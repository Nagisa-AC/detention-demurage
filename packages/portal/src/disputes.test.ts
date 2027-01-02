import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";
import { cutoffBasis, formatDeadlineDay, mustBeSentBy, sendByText } from "./dispute-deadline";
import { approvalRequestedNotice, carrierSendOutcome, carrierSesConfig, disputeAddress, portalOrigin, sesCarrierMailer, sesDisputeMailer } from "./dispute-mail";
import { s3DisputeStore } from "./dispute-store";
import { isAddress } from "./sample-mail";
import { isMaterialSha, isPackageId, parsePackageDetail, parsePackageList } from "./disputes";

const ID = "11111111-1111-4111-8111-111111111111";
const SHA = "a".repeat(64);
const SUMMARY = {
  id: ID,
  reference: "TM-0123456789",
  invoice_number: "SL-1",
  carrier: "sample_line",
  prepared_at: "2026-12-18T12:00:00Z",
  state: { state: "awaiting_approval", waiting_for_checks: false, expires_at: "2027-01-17T12:00:00Z", lapse_reason: null, approved_at: null },
  requested_amount: 100,
  requested_currency: "USD",
  amount_state: "established",
};
const DETAIL = {
  ...SUMMARY,
  subject: "Invoice SL-1: request for review",
  body: "Body\n\nTidemark ref: TM-0123456789",
  recipient_email: "disputes@example-line.test",
  legal_name: "Harbor Home Goods LLC",
  deadline: { kind: "no_deadline_found", last_day: null, time_zone: null, cutoff_at: null },
  material_sha256: SHA,
  attachments: [
    { id: ID, role: "authorization", filename: "Authorization.pdf", bytes: 1200 },
    { id: ID, role: "something_else", filename: "x.pdf", bytes: 1 },
  ],
  approval: null,
  change_request: null,
  decline: null,
  withdrawal: null,
};

describe("dispute package parsing", () => {
  it("reads a package and drops what it does not know", () => {
    const detail = parsePackageDetail(DETAIL);
    expect(detail).toMatchObject({ id: ID, requestedAmount: "100", amountState: "established", materialSha256: SHA, recipientEmail: "disputes@example-line.test" });
    expect(detail?.attachments).toEqual([{ id: ID, role: "authorization", filename: "Authorization.pdf", bytes: 1200 }]);
    expect(detail?.state).toEqual({ state: "awaiting_approval", waitingForChecks: false, expiresAt: "2027-01-17T12:00:00Z", lapseReason: null, approvedAt: null });
  });

  it("shows no dollar amount for a review-only package, and refuses a bad hash, state or amount state", () => {
    expect(parsePackageDetail({ ...DETAIL, amount_state: "not_established", requested_amount: null })?.requestedAmount).toBeNull();
    expect(parsePackageDetail({ ...DETAIL, material_sha256: "x" })).toBeNull();
    expect(parsePackageDetail({ ...DETAIL, state: { state: "sent" } })).toBeNull();
    expect(parsePackageDetail({ ...DETAIL, amount_state: "maybe" })).toBeNull();
    expect(parsePackageDetail(null)).toBeNull();
  });

  it("reads the send states and a withdrawal recorded after sending began (D3a-3)", () => {
    for (const state of ["sending", "outcome_unknown", "submitted"]) {
      expect(parsePackageDetail({ ...DETAIL, state: { ...SUMMARY.state, state } })?.state.state).toBe(state);
    }
    const after = parsePackageDetail({ ...DETAIL, withdrawal: { email: "a@harbor.test", by_staff: false, at: "2026-12-19T12:00:00Z", after_send_started: true } });
    expect(after?.withdrawal).toEqual({ email: "a@harbor.test", byStaff: false, at: "2026-12-19T12:00:00Z", afterSendStarted: true });
    const before = parsePackageDetail({ ...DETAIL, withdrawal: { email: "a@harbor.test", by_staff: false, at: "2026-12-19T12:00:00Z" } });
    expect(before?.withdrawal?.afterSendStarted).toBe(false);
  });

  it("reads what the sends came to, and treats anything unknown as uncertain (D3a-4a)", () => {
    for (const state of ["none", "sending", "uncertain", "sent"]) expect(parsePackageDetail({ ...DETAIL, send_state: state })?.sendState).toBe(state);
    for (const state of ["none", "sending", "uncertain", "sent"]) expect(parsePackageDetail({ ...DETAIL, other_send_state: state })?.otherSendState).toBe(state);
    expect(parsePackageDetail(DETAIL)?.sendState).toBe("uncertain");
    expect(parsePackageDetail(DETAIL)?.otherSendState).toBe("uncertain");
    expect(parsePackageDetail({ ...DETAIL, send_state: "delivered" })?.sendState).toBe("uncertain");
  });

  it("gives customers the configured dispute address only", () => {
    expect(disputeAddress({ DISPUTE_FROM: "audits@example.test" })).toBe("audits@example.test");
    expect(disputeAddress({})).toBeNull();
    expect(disputeAddress({ DISPUTE_FROM: "not an address" })).toBeNull();
  });

  it("lists packages only for an approver", () => {
    expect(parsePackageList({ approver: true, packages: [SUMMARY, { id: "x" }] }).packages.map((p) => p.id)).toEqual([ID]);
    expect(parsePackageList({ approver: "yes", packages: [] }).approver).toBe(false);
    expect(parsePackageList(null)).toEqual({ approver: false, packages: [] });
  });

  it("accepts only uuids and lower-case hashes", () => {
    expect(isPackageId(ID)).toBe(true);
    expect(isPackageId("../x")).toBe(false);
    expect(isMaterialSha(SHA)).toBe(true);
    expect(isMaterialSha(SHA.toUpperCase())).toBe(false);
  });
});

describe("dispute package copies", () => {
  it("reads exactly the pinned version under disputes/packages/ and nothing else", async () => {
    const sent: GetObjectCommand[] = [];
    const client = {
      send: async (command: GetObjectCommand) => {
        sent.push(command);
        return { Body: { transformToWebStream: () => new ReadableStream<Uint8Array>() }, ContentLength: 5 };
      },
    } as unknown as Pick<S3Client, "send">;
    const store = s3DisputeStore(client, "bucket");
    const key = `disputes/packages/${ID}/${ID}/invoice-${SHA}.pdf`;
    expect(await store.getVersion(key, "v-7")).toMatchObject({ contentLength: 5 });
    expect(sent[0]?.input).toEqual({ Bucket: "bucket", Key: key, VersionId: "v-7" });
    for (const [badKey, version] of [
      [`documents/${ID}/${SHA}.pdf`, "v-7"],
      [`authorizations/${ID}/${SHA}.pdf`, "v-7"],
      [`disputes/packages/../sent/${ID}.pdf`, "v-7"],
      [key, ""],
      [key, "null"],
    ] as const) {
      expect(await store.getVersion(badKey, version), `${badKey} ${version}`).toBeNull();
    }
    expect(sent).toHaveLength(1);
  });

  it("answers null for a missing version and throws other errors", async () => {
    const missing = s3DisputeStore({ send: async () => Promise.reject(Object.assign(new Error("gone"), { name: "NoSuchVersion" })) } as never, "b");
    expect(await missing.getVersion(`disputes/packages/${ID}/x.pdf`, "v")).toBeNull();
    const broken = s3DisputeStore({ send: async () => Promise.reject(Object.assign(new Error("denied"), { name: "AccessDenied" })) } as never, "b");
    await expect(broken.getVersion(`disputes/packages/${ID}/x.pdf`, "v")).rejects.toThrow("denied");
  });
});

describe("dispute customer notices", () => {
  it("carries a portal link and nothing about the dispute", () => {
    const notice = approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test");
    expect(notice.to).toBe("grace@harbor.test");
    expect(notice.text).toContain(`https://portal.tidemark.test/disputes/${ID}`);
    expect(notice.subject + notice.text).not.toMatch(/\$|USD|SL-1|sample_line|invoice number/i);
  });

  it("a late request has its own notice: the window has passed and the carrier may refuse, with no fact of the dispute", () => {
    expect(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test", null, true)).toEqual({
      to: "grace@harbor.test",
      subject: "A late dispute request is ready for your approval",
      text: [
        "Tidemark has prepared a late dispute request for your approval.",
        "",
        "The carrier's dispute window has passed, so the carrier may refuse it.",
        "",
        "Sign in to review it, preview its attachments, and approve, ask for changes or decline:",
        `https://portal.tidemark.test/disputes/${ID}`,
        "",
        "Nothing is sent to the carrier until an approver named in your authorization approves it.",
      ].join("\n"),
    });
  });

  it("tells the approver the send-by time when the package has a deadline, and nothing else about it", () => {
    // No carrier time zone: the cutoff is the start of Jan 7 in New York, so the send-by time is Jan 6, 11:59 PM ET.
    const notice = approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test", sendByText("2027-01-07T05:00:00Z"));
    expect(notice.text).toContain("It must be sent to the carrier by Jan 6, 2027, 11:59 PM ET");
    expect(notice.subject + notice.text).not.toMatch(/\$|USD|SL-1|sample_line|invoice number|2027-01/i);
    expect(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test", null).text).not.toContain("must be sent");
  });

  it("words the deadline as the actual send-by time, with dates like Jan 7, 2027", () => {
    expect(formatDeadlineDay("2027-01-07")).toBe("Jan 7, 2027");
    expect(formatDeadlineDay("not a day")).toBe("not a day");
    // No zone entered: stored cutoff = start of the last day in New York (EST in January, EDT in July).
    const ny = { kind: "printed_open", lastDay: "2027-01-07", timeZone: null, cutoffAt: "2027-01-07T05:00:00.000Z" };
    expect(mustBeSentBy(ny)).toBe("Must be sent by Jan 6, 2027, 11:59 PM ET");
    expect(cutoffBasis(ny)).toBe("Last day to dispute: Jan 7, 2027. No carrier time zone was entered, so the cutoff is the start of that day in New York.");
    expect(mustBeSentBy({ ...ny, lastDay: "2027-07-07", cutoffAt: "2027-07-07T04:00:00Z" })).toBe("Must be sent by Jul 6, 2027, 11:59 PM ET");
    // A carrier zone: the cutoff is the end of the last day there, shown in Eastern time.
    const berlin = { kind: "conflicting_resolved", lastDay: "2027-01-07", timeZone: "Europe/Berlin", cutoffAt: "2027-01-07T23:00:00Z" };
    expect(mustBeSentBy(berlin)).toBe("Must be sent by Jan 7, 2027, 5:59 PM ET");
    expect(cutoffBasis(berlin)).toBe("Last day to dispute: Jan 7, 2027, until the end of that day in Europe/Berlin.");
    // No deadline found: no cutoff, nothing to say.
    expect(mustBeSentBy({ kind: "no_deadline_found", lastDay: null, timeZone: null, cutoffAt: null })).toBeNull();
    expect(cutoffBasis({ kind: "no_deadline_found", lastDay: null, timeZone: null, cutoffAt: null })).toBeNull();
    for (const text of [mustBeSentBy(ny), cutoffBasis(ny), mustBeSentBy(berlin), cutoffBasis(berlin)]) expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("accepts only a plain https origin for the link", () => {
    expect(portalOrigin("https://portal.tidemark.test")).toBe("https://portal.tidemark.test");
    expect(portalOrigin("https://portal.tidemark.test/")).toBe("https://portal.tidemark.test");
    for (const bad of [undefined, "", "http://portal.tidemark.test", "https://portal.tidemark.test/x", "https://u:p@portal.tidemark.test", "https://portal.tidemark.test/?a=1", "not a url"]) {
      expect(portalOrigin(bad), String(bad)).toBeNull();
    }
  });

  it("sends from DISPUTE_FROM only, and returns SES's message id", async () => {
    expect(sesDisputeMailer({})).toBeNull();
    expect(sesDisputeMailer({ DISPUTE_FROM: "not an address" })).toBeNull();
    const sent: SendEmailCommand[] = [];
    const client = {
      send: async (command: SendEmailCommand) => {
        sent.push(command);
        return { MessageId: "ses-1" };
      },
    } as unknown as Pick<SESv2Client, "send">;
    const mailer = sesDisputeMailer({ DISPUTE_FROM: "audits@tidemark.test" }, client);
    expect(await mailer?.(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test"))).toBe("ses-1");
    expect(sent[0]?.input).toMatchObject({ FromEmailAddress: "Tidemark <audits@tidemark.test>", Destination: { ToAddresses: ["grace@harbor.test"] } });
    const empty = sesDisputeMailer({ DISPUTE_FROM: "audits@tidemark.test" }, { send: async () => ({}) } as never);
    await expect(empty?.(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test"))).rejects.toThrow("SES returned no message id.");
  });

  it("sends as Tidemark while the address part stays the bare sender the IAM ses:FromAddress condition names", async () => {
    expect(sesDisputeMailer({ DISPUTE_FROM: "Tidemark <audits@tidemarkaudit.com>" })).toBeNull();
    const sent: SendEmailCommand[] = [];
    const client = {
      send: async (command: SendEmailCommand) => {
        sent.push(command);
        return { MessageId: "ses-1" };
      },
    } as unknown as Pick<SESv2Client, "send">;
    await sesDisputeMailer({ DISPUTE_FROM: "audits@tidemarkaudit.com" }, client)?.(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test"));
    const header = sent[0]?.input.FromEmailAddress ?? "";
    expect(header).toBe("Tidemark <audits@tidemarkaudit.com>");
    // RFC 5322 name-addr: display-name SP "<" addr-spec ">". SES takes ses:FromAddress from the addr-spec only.
    const parsed = /^([^<>]+) <([^<>]+)>$/.exec(header);
    expect(parsed?.[1]).toBe("Tidemark");
    expect(parsed?.[2]).toBe("audits@tidemarkaudit.com");
    expect(isAddress(parsed?.[2])).toBe(true);
    expect(header).not.toMatch(/[\r\n]/);
  });
});

describe("carrier email through SES (D3a-3)", () => {
  const RAW = new TextEncoder().encode("From: x\r\n\r\nbody");
  const EMAIL = { raw: RAW, to: "disputes@sample-line.example", attemptId: ID, reference: "TM-0123456789" };

  it("sends the raw email as Tidemark to the carrier with a blind copy to audits@, tagged, and returns SES's id", async () => {
    expect(sesCarrierMailer({})).toBeNull();
    expect(sesCarrierMailer({ DISPUTE_FROM: "Tidemark <audits@tidemarkaudit.com>" })).toBeNull();
    const sent: SendEmailCommand[] = [];
    const client = {
      send: async (command: SendEmailCommand) => {
        sent.push(command);
        return { MessageId: "0100018c-abc" };
      },
    } as unknown as Pick<SESv2Client, "send">;
    expect(await sesCarrierMailer({ DISPUTE_FROM: "audits@tidemarkaudit.com" }, client)?.(EMAIL)).toBe("0100018c-abc");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual({
      FromEmailAddress: "Tidemark <audits@tidemarkaudit.com>",
      Destination: { ToAddresses: ["disputes@sample-line.example"], BccAddresses: ["audits@tidemarkaudit.com"] },
      Content: { Raw: { Data: RAW } },
      EmailTags: [
        { Name: "tidemark_attempt", Value: ID },
        { Name: "tidemark_ref", Value: "TM-0123456789" },
      ],
    });
    const empty = sesCarrierMailer({ DISPUTE_FROM: "audits@tidemarkaudit.com" }, { send: async () => ({}) } as never);
    await expect(empty?.(EMAIL)).rejects.toThrow("SES returned no message id.");
  });

  it("sends customer notices through the same client as carrier email when none is given, so without SDK retries", async () => {
    const configs: unknown[] = [];
    const send = SESv2Client.prototype.send;
    SESv2Client.prototype.send = async function (this: SESv2Client) {
      configs.push(await this.config.maxAttempts());
      return { MessageId: "ses-1" };
    } as never;
    try {
      await sesDisputeMailer({ DISPUTE_FROM: "audits@tidemarkaudit.com" })?.(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test"));
    } finally {
      SESv2Client.prototype.send = send;
    }
    expect(configs).toEqual([1]);
  });

  it("turns SDK retries off, so a failed call reaches SES once", async () => {
    expect(carrierSesConfig()).toMatchObject({ maxAttempts: 1, region: "us-east-2" });
    let calls = 0;
    const client = new SESv2Client({
      ...carrierSesConfig(),
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      requestHandler: {
        // A dropped connection: the SDK's standard retry strategy retries this when maxAttempts allows.
        handle: async () => {
          calls += 1;
          throw Object.assign(new Error("socket hang up"), { name: "TimeoutError", code: "ECONNRESET" });
        },
      },
    });
    const env = { DISPUTE_FROM: "audits@tidemarkaudit.com" };
    const error = await sesCarrierMailer(env, client)?.(EMAIL).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(calls).toBe(1);
    expect(carrierSendOutcome(error).outcome).toBe("unknown");
    // A customer notice too: one call, and the lost connection is not a refusal.
    const lost = await sesDisputeMailer(env, client)?.(approvalRequestedNotice("https://portal.tidemark.test", ID, "grace@harbor.test")).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(calls).toBe(2);
    expect(carrierSendOutcome(lost).outcome).toBe("unknown");
  });

  it("calls an SES refusal rejected, and a timeout, network failure, 5xx, throttling or anything else unknown", () => {
    const sdk = (name: string, status?: number) => Object.assign(new Error(name), { name, $metadata: status === undefined ? {} : { httpStatusCode: status } });
    for (const [name, status] of [
      ["MessageRejected", 400],
      ["AccountSuspendedException", 400],
      ["SendingPausedException", 400],
      ["BadRequestException", 400],
      ["NotFoundException", 404],
      ["LimitExceededException", 400],
      ["AccessDeniedException", 403],
      ["SomethingNew", 400],
    ] as const) {
      expect(carrierSendOutcome(sdk(name, status)), name).toEqual({ outcome: "rejected", code: name });
    }
    expect(carrierSendOutcome(sdk("InternalFailure", 500))).toEqual({ outcome: "unknown", code: "InternalFailure" });
    expect(carrierSendOutcome(sdk("MessageRejected", 503)).outcome).toBe("unknown");
    expect(carrierSendOutcome(sdk("RequestTimeout", 408)).outcome).toBe("unknown");
    // Throttling and HTTP 429 are unknown (plan 3.6), whatever the name or status that comes with them.
    for (const [name, status] of [
      ["TooManyRequestsException", 429],
      ["TooManyRequestsException", 400],
      ["TooManyRequestsException", undefined],
      ["Throttling", 400],
      ["ThrottlingException", 400],
      ["SomethingNew", 429],
      ["MessageRejected", 429],
    ] as const) {
      expect(carrierSendOutcome(sdk(name, status)), `${name} ${status ?? ""}`).toEqual({ outcome: "unknown", code: name });
    }
    expect(carrierSendOutcome(sdk("TimeoutError"))).toEqual({ outcome: "unknown", code: "TimeoutError" });
    expect(carrierSendOutcome(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })).outcome).toBe("unknown");
    expect(carrierSendOutcome(new Error("SES returned no message id."))).toEqual({ outcome: "unknown", code: "Error" });
    expect(carrierSendOutcome("weird")).toEqual({ outcome: "unknown", code: "Error" });
    expect(carrierSendOutcome(sdk("bad name; with spaces", 400)).code).toBe("Error");
  });
});
