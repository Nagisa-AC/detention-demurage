import { createHmac, timingSafeEqual } from "node:crypto";
import { disputeAddress, disputeUpdateNotice, portalOrigin, type UpdateNoticeKind } from "portal/dispute-mail";
import { updateView, type DisputeUpdate, type UpdateView } from "portal/dispute-update";
import { NOTICES_NOT_SET_UP, addablePeople, field, oneLine, text } from "./dispute-packages";
import { isUuid } from "./intake/limits";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * What a customer is told about a sent dispute, always in two steps: a preview, then the confirmation of exactly that
 * preview. The preview carries a token, a signature over everything it showed and who asked for it. The confirmation
 * builds the preview again from the database and the settings delivery uses, and saves nothing unless the token still
 * fits. So a request that never saw a preview has no token, and one whose approvers, wording, version or email changed
 * gets the new preview back. The database compares the approvers once more under the customer's lock.
 */

const CHANGED = "This changed since you opened it. Reload.";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What staff read when their confirmation does not fit what would happen now. */
export const REVIEW_AGAIN = "Nothing was recorded or sent. What the customer would get, or who would be emailed, is not what you reviewed. Check it again.";

export type UpdateWording = { update: string; action: string; dueOn: string };

/** recorded: the update goes in with the email. The other three change an email already recorded. */
export type UpdateKind = "recorded" | "written" | "corrected" | "withdrawn";

export type UpdateRequest = {
  customerId: string;
  packageId: string;
  /** Empty when the email is not recorded yet. */
  correspondenceId: string;
  /** The version staff saw; 0 when the email is not recorded yet. */
  version: number;
  kind: UpdateKind;
  wording: UpdateWording;
  notify: boolean;
};

export type Approver = { portalUserId: string; email: string };

export type UpdatePreview = {
  view: UpdateView;
  notify: boolean;
  /** Empty when the customer has no active approver, or staff chose not to email. */
  recipients: Approver[];
  /** The email each of them gets. Null when none goes out. */
  email: { subject: string; text: string } | null;
  /** Why no email can go out although staff want one. */
  problem: string | null;
  token: string;
};

/** passed: a newer version is on file than the one staff saw. Versions only go up, so nothing can be saved from it. */
export type PreviewResult = { ok: true; preview: UpdatePreview } | { ok: false; message: string; passed?: true };

export type UpdateEnv = Record<string, string | undefined>;

/** Plain checks of the customer's fields. Null when fine. */
export function wordingProblem(wording: UpdateWording): string | null {
  const update = oneLine(wording.update);
  const action = oneLine(wording.action);
  if (update === "") return 'Write the update for the customer, or untick "Also tell the customer".';
  if (update.length < 3 || update.length > 1000) return "Keep the customer update to 3 to 1,000 characters.";
  if (action !== "" && (action.length < 3 || action.length > 500)) return "Keep the requested action to 3 to 500 characters.";
  if (wording.dueOn !== "" && action === "") return "A due date needs a requested action.";
  if (wording.dueOn !== "" && !ISO_DAY.test(wording.dueOn)) return "Enter the due date as a date.";
  return null;
}

/** Builds what the customer would see and get if this were confirmed now. Writes nothing. */
export async function previewUpdate(sql: ReviewSql, request: UpdateRequest, staff: Reviewer, env: UpdateEnv, now = new Date()): Promise<PreviewResult> {
  const recorded = request.kind === "recorded";
  if (!isUuid(request.customerId) || !isUuid(request.packageId) || !Number.isSafeInteger(request.version)) return { ok: false, message: CHANGED };
  if (recorded ? request.correspondenceId !== "" || request.version !== 0 : !isUuid(request.correspondenceId)) return { ok: false, message: CHANGED };
  const withdrawn = request.kind === "withdrawn";
  const wording = { update: oneLine(request.wording.update), action: oneLine(request.wording.action), dueOn: request.wording.dueOn };
  if (!withdrawn) {
    const problem = wordingProblem(wording);
    if (problem !== null) return { ok: false, message: problem };
  }
  const secret = env.DD_SESSION_SECRET;
  if (secret === undefined || secret === "") return { ok: false, message: "Previews are not configured." };
  const read = await sql.query<{ v: unknown }>(`SELECT staff_dispute_update_basis($1::uuid, $2::uuid, $3::uuid, clock_timestamp()) AS v`, [
    request.customerId,
    request.packageId,
    recorded ? null : request.correspondenceId,
  ]);
  const basis = read.rows[0]?.v;
  const reference = text(basis, "reference");
  if (reference === null) return { ok: false, message: CHANGED };
  const version = Number(field(basis, "version"));
  if (version !== request.version) return { ok: false, message: "Someone changed this update since you opened it. Reload.", ...(version > request.version ? { passed: true as const } : {}) };

  const kept = request.kind === "corrected" || withdrawn;
  const item: DisputeUpdate = {
    id: "preview",
    at: (kept ? text(basis, "shown_at") : null) ?? now.toISOString(),
    state: request.kind === "corrected" ? "corrected" : withdrawn ? "withdrawn" : "current",
    changedAt: kept ? now.toISOString() : null,
    update: withdrawn ? null : wording.update,
    action: withdrawn || wording.action === "" ? null : wording.action,
    dueOn: withdrawn || wording.dueOn === "" ? null : wording.dueOn,
  };
  const from = disputeAddress(env);
  const origin = portalOrigin(env.PORTAL_URL);
  const recipients = request.notify ? addablePeople(field(basis, "approvers")) : [];
  const ready = from !== null && origin !== null;
  const email = recipients.length > 0 && ready ? disputeUpdateNotice(origin, request.packageId, "", noticeKind(item), item.dueOn) : null;
  const shown = {
    view: updateView(item, reference, from),
    notify: request.notify,
    recipients,
    email: email === null ? null : { subject: email.subject, text: email.text },
    problem: recipients.length > 0 && !ready ? NOTICES_NOT_SET_UP : null,
  };
  const token = createHmac("sha256", secret)
    .update(`dispute-update-preview\n${JSON.stringify([staff.sub, request.customerId, request.packageId, request.correspondenceId, request.version, request.kind, wording, shown])}`)
    .digest("base64url");
  return { ok: true, preview: { ...shown, token } };
}

/** The same rule as dispute_notice_kind, which names the email that is really sent. */
function noticeKind(item: DisputeUpdate): UpdateNoticeKind {
  if (item.state === "corrected") return "update_corrected";
  if (item.state === "withdrawn") return "update_withdrawn";
  return item.action === null ? "carrier_response" : "action_required";
}

export type Confirmation = { ok: true; preview: UpdatePreview } | { ok: false; message: string; preview?: UpdatePreview; passed?: true };

/** Whether token confirms what would happen now. If not, the preview to review instead. */
export async function confirmPreview(sql: ReviewSql, request: UpdateRequest, token: string, staff: Reviewer, env: UpdateEnv, now?: Date): Promise<Confirmation> {
  const built = await previewUpdate(sql, request, staff, env, now);
  if (!built.ok) return built;
  const given = Buffer.from(token);
  const expected = Buffer.from(built.preview.token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, message: REVIEW_AGAIN, preview: built.preview };
  return built;
}

/** The list as record_dispute_correspondence and change_dispute_update compare it. */
export function approversJson(recipients: readonly Approver[]): string {
  return JSON.stringify(recipients.map((person) => ({ portal_user_id: person.portalUserId, email: person.email })));
}

export type ChangeResult = { ok: true; existing: boolean } | { ok: false; message: string; preview?: UpdatePreview };

/**
 * Writes a new update, a correction or a withdrawal on a recorded email, once staff confirmed its preview. Sends
 * nothing: the caller tells the approvers with sendUpdateNotices. reason is for staff only and not part of the preview.
 */
export async function changeUpdate(
  sql: ReviewSql,
  input: { request: UpdateRequest; token: string; reason: string; staff: Reviewer; env: UpdateEnv },
): Promise<ChangeResult> {
  const { request, staff, env } = input;
  if (request.kind === "recorded") return { ok: false, message: CHANGED };
  const reason = oneLine(input.reason);
  if (request.kind !== "written" && (reason.length < 3 || reason.length > 500)) return { ok: false, message: "Say why, for staff only, in 3 to 500 characters." };
  const confirmed = await confirmPreview(sql, request, input.token, staff, env);
  // Without a fitting token only one case goes on: a newer version is on file. The database writes nothing then; it
  // says whether that version is this same change, saved by a first click on the same button.
  if (!confirmed.ok && confirmed.passed !== true) return confirmed;
  const withdrawn = request.kind === "withdrawn";
  let value: unknown;
  try {
    const result = await sql.query<{ v: unknown }>(
      `SELECT change_dispute_update($1::uuid, $2::uuid, $3::integer, $4, $5, $6, $7::date, $8, $9::boolean, $10::jsonb, $11, $12) AS v`,
      [
        request.customerId,
        request.correspondenceId,
        request.version,
        request.kind,
        withdrawn ? null : oneLine(request.wording.update),
        withdrawn ? null : orNull(oneLine(request.wording.action)),
        withdrawn ? null : orNull(request.wording.dueOn),
        request.kind === "written" ? null : reason,
        request.notify,
        approversJson(confirmed.ok ? confirmed.preview.recipients : []),
        staff.sub,
        staff.name,
      ],
    );
    value = result.rows[0]?.v;
  } catch (error) {
    const message = reviewMessage(error);
    if (message === null) throw error;
    return { ok: false, message };
  }
  const outcome = text(value, "outcome");
  if (outcome === "approvers_changed") return reviewAgain(sql, request, staff, env);
  if (outcome !== "changed" && outcome !== "existing") throw new Error("change_dispute_update returned no outcome.");
  return { ok: true, existing: outcome === "existing" };
}

/** The refusal when the approvers changed after the token was checked, with the preview as it is now. */
export async function reviewAgain(sql: ReviewSql, request: UpdateRequest, staff: Reviewer, env: UpdateEnv): Promise<{ ok: false; message: string; preview?: UpdatePreview }> {
  const built = await previewUpdate(sql, request, staff, env);
  return built.ok ? { ok: false, message: REVIEW_AGAIN, preview: built.preview } : built;
}

function orNull(value: string): string | null {
  return value === "" ? null : value;
}
