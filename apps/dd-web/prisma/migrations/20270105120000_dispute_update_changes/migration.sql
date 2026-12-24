-- Changes to a customer update on a dispute: a preview staff confirm, corrections, withdrawals and new updates.
-- Rollout: apply this migration, then merge. No Terraform and no worker change. Applies after
-- 20270102120000_file_closure and does not depend on 20270102180000_sent_disputes or 20270103120000_money_v2.
-- Between the two steps the old app still records emails. A customer update it sends is refused, because it cannot
-- show staff a preview; everything else it does is unchanged.
--
-- 1. DisputeUpdateChange: every version of an update after the one recorded with its email. Append-only.
-- 2. Notices per version: DisputeNoticeRecipient.change_id. Claims, results and resolutions name a recipient, so
--    they belong to that version too. A notice for older wording reads replaced: a status read from the versions, never written.
-- 3. The writers and readers. Nothing here changes an email record, a bounce, an address or a dispute.

-- ---------------------------------------------------------------------------
-- 1. Versions. Version 0 is what was recorded with the email (DisputeCorrespondence), if anything was. The unique
--    index on (correspondence_id, version) and the version staff saw make one of two changes at once fail.
--    written: a new update, on an email that had none or whose update was withdrawn. corrected, withdrawn: with a
--    reason only staff see. dd_portal gets the latest version's words through its package page and nothing else.
-- ---------------------------------------------------------------------------
CREATE TABLE "DisputeUpdateChange" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "correspondence_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "customer_update" TEXT,
    "customer_action" TEXT,
    "customer_due_on" DATE,
    "reason" TEXT,
    "notify" BOOLEAN NOT NULL,
    "changed_by_sub" TEXT NOT NULL,
    "changed_by_name" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "audit_event_id" UUID NOT NULL,
    CONSTRAINT "DisputeUpdateChange_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DisputeUpdateChange_version_check" CHECK (version >= 1),
    CONSTRAINT "DisputeUpdateChange_kind_check" CHECK (
      (kind = 'written' AND customer_update IS NOT NULL AND reason IS NULL)
      OR (kind = 'corrected' AND customer_update IS NOT NULL AND reason IS NOT NULL)
      OR (kind = 'withdrawn' AND num_nonnulls(customer_update, customer_action, customer_due_on) = 0 AND reason IS NOT NULL)
    ),
    CONSTRAINT "DisputeUpdateChange_text_check" CHECK (
      (customer_update IS NULL OR char_length(btrim(customer_update)) BETWEEN 3 AND 1000)
      AND (customer_action IS NULL OR char_length(btrim(customer_action)) BETWEEN 3 AND 500)
      AND (customer_due_on IS NULL OR customer_action IS NOT NULL)
      AND (reason IS NULL OR char_length(btrim(reason)) BETWEEN 3 AND 500)
    ),
    CONSTRAINT "DisputeUpdateChange_by_check" CHECK (
      char_length(btrim(changed_by_sub)) BETWEEN 1 AND 200 AND char_length(btrim(changed_by_name)) BETWEEN 1 AND 200
    )
);
CREATE UNIQUE INDEX "DisputeUpdateChange_version_key" ON "DisputeUpdateChange"("correspondence_id", "version");
CREATE UNIQUE INDEX "DisputeUpdateChange_id_correspondence_key" ON "DisputeUpdateChange"("id", "correspondence_id");
CREATE INDEX "DisputeUpdateChange_customer_id_idx" ON "DisputeUpdateChange"("customer_id");
ALTER TABLE "DisputeUpdateChange" ADD CONSTRAINT "DisputeUpdateChange_correspondence_fkey"
  FOREIGN KEY ("correspondence_id", "customer_id") REFERENCES "DisputeCorrespondence"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "DisputeUpdateChange" ADD CONSTRAINT "DisputeUpdateChange_audit_event_id_fkey"
  FOREIGN KEY ("audit_event_id") REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TRIGGER dispute_row_immutable BEFORE UPDATE OR DELETE ON "DisputeUpdateChange" FOR EACH ROW EXECUTE FUNCTION dispute_row_immutable();
CREATE TRIGGER prospect_refused BEFORE INSERT ON "DisputeUpdateChange" FOR EACH ROW EXECUTE FUNCTION prospect_refused('carrier correspondence');
REVOKE ALL ON TABLE "DisputeUpdateChange" FROM PUBLIC;
REVOKE ALL ON TABLE "DisputeUpdateChange" FROM dd_app, dd_portal, dd_portal_reader;

-- ---------------------------------------------------------------------------
-- 2. Notices per version. change_id is null for the wording recorded with the email, as on every existing row.
--    One row per person, or one row for nobody, in each version.
-- ---------------------------------------------------------------------------
ALTER TABLE "DisputeNoticeRecipient" ADD COLUMN "change_id" UUID;
ALTER TABLE "DisputeNoticeRecipient" ADD CONSTRAINT "DisputeNoticeRecipient_change_fkey"
  FOREIGN KEY ("change_id", "correspondence_id") REFERENCES "DisputeUpdateChange"("id", "correspondence_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
DROP INDEX "DisputeNoticeRecipient_person_key";
DROP INDEX "DisputeNoticeRecipient_nobody_key";
CREATE UNIQUE INDEX "DisputeNoticeRecipient_person_key" ON "DisputeNoticeRecipient"("correspondence_id", COALESCE("change_id", "correspondence_id"), "portal_user_id") WHERE portal_user_id IS NOT NULL;
CREATE UNIQUE INDEX "DisputeNoticeRecipient_nobody_key" ON "DisputeNoticeRecipient"("correspondence_id", COALESCE("change_id", "correspondence_id")) WHERE portal_user_id IS NULL;

ALTER TABLE "DisputeCustomerNotice" DROP CONSTRAINT "DisputeCustomerNotice_kind_check";
ALTER TABLE "DisputeCustomerNotice" ADD CONSTRAINT "DisputeCustomerNotice_kind_check" CHECK (
  (kind = 'approval_requested' AND num_nonnulls(correspondence_id, recipient_id, claim_id) = 0)
  OR (kind IN ('carrier_response', 'action_required', 'update_corrected', 'update_withdrawn')
      AND num_nonnulls(correspondence_id, recipient_id, claim_id) = 3 AND approval_claim_id IS NULL)
);

-- The latest change of an update, null while only the wording recorded with the email (or nothing) stands.
CREATE FUNCTION dispute_update_current(p_correspondence uuid) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT id FROM "DisputeUpdateChange" WHERE correspondence_id = p_correspondence ORDER BY version DESC LIMIT 1
$$;

CREATE FUNCTION dispute_update_version(p_correspondence uuid) RETURNS integer
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(max(version), 0) FROM "DisputeUpdateChange" WHERE correspondence_id = p_correspondence
$$;

-- Every version of one update. shown_at: the day the customer sees it under, which is when it was first written;
-- a correction keeps it, and an update written after a withdrawal starts its own.
CREATE FUNCTION dispute_update_versions(p_correspondence uuid) RETURNS TABLE (
  version integer, kind text, customer_update text, customer_action text, customer_due_on date,
  reason text, notify boolean, by_name text, at timestamptz, shown_at timestamptz, latest boolean
)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT x.version, x.kind, x.customer_update, x.customer_action, x.customer_due_on, x.reason, x.notify, x.by_name, x.at,
         max(x.at) FILTER (WHERE x.kind IN ('recorded', 'written')) OVER (ORDER BY x.version),
         x.version = max(x.version) OVER ()
  FROM (
    SELECT 0 AS version, 'recorded' AS kind, c.customer_update, c.customer_action, c.customer_due_on, NULL::text AS reason, true AS notify,
           c.recorded_by_name AS by_name, c.recorded_at AS at
    FROM "DisputeCorrespondence" c WHERE c.id = p_correspondence AND c.customer_update IS NOT NULL
    UNION ALL
    SELECT h.version, h.kind, h.customer_update, h.customer_action, h.customer_due_on, h.reason, h.notify, h.changed_by_name, h.at
    FROM "DisputeUpdateChange" h WHERE h.correspondence_id = p_correspondence
  ) x
$$;

-- What one recipient's email is about, from their own version.
CREATE FUNCTION dispute_notice_kind(p_recipient uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN h.kind = 'corrected' THEN 'update_corrected'
              WHEN h.kind = 'withdrawn' THEN 'update_withdrawn'
              WHEN (CASE WHEN r.change_id IS NULL THEN c.customer_action ELSE h.customer_action END) IS NULL THEN 'carrier_response'
              ELSE 'action_required' END
  FROM "DisputeNoticeRecipient" r
  JOIN "DisputeCorrespondence" c ON c.id = r.correspondence_id
  LEFT JOIN "DisputeUpdateChange" h ON h.id = r.change_id
  WHERE r.id = p_recipient
$$;

-- True when any try to email this person has no result: the email may have gone out.
CREATE FUNCTION dispute_recipient_uncertain(p_recipient uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "DisputeNoticeClaim" k WHERE k.recipient_id = p_recipient
                 AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.claim_id = k.id))
$$;

-- Whether any email about this went out or may have, whatever the status says now: a retry that failed, or a
-- resolution by hand, does not take back an earlier try.
CREATE FUNCTION dispute_recipient_reached(p_recipient uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT dispute_recipient_uncertain(p_recipient)
      OR EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.recipient_id = p_recipient AND n.state = 'sent')
$$;

-- Whether any try is still inside its 5 minutes without a result. Not the same as status 'sending', which a success
-- of an earlier try hides.
CREATE FUNCTION dispute_recipient_sending(p_recipient uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (SELECT 1 FROM "DisputeNoticeClaim" k WHERE k.recipient_id = p_recipient AND p_at < k.at + interval '5 minutes'
                 AND NOT EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.claim_id = k.id))
$$;

-- Who a new version would be emailed to now. The preview shows this list; the writers compare it under the
-- customer's lock, which adding or removing an approver and changing the authorization also take.
CREATE FUNCTION dispute_active_approvers(p_customer uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('portal_user_id', u.id, 'email', u.email) ORDER BY u.email, u.id), '[]'::jsonb)
  FROM "PortalUser" u WHERE u.customer_id = p_customer AND dispute_approver_active(p_customer, u.id, p_at) IS TRUE
$$;

-- Who one version is for: everyone in p_approvers, or one row for nobody.
CREATE FUNCTION dispute_add_update_recipients(p_customer uuid, p_correspondence uuid, p_change uuid, p_approvers jsonb, p_sub text, p_name text, p_event uuid) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public
AS $$
  INSERT INTO "DisputeNoticeRecipient" (customer_id, correspondence_id, change_id, portal_user_id, added_by_sub, added_by_name, audit_event_id)
  SELECT p_customer, p_correspondence, p_change, (a.value->>'portal_user_id')::uuid, btrim(p_sub), btrim(p_name), p_event
  FROM jsonb_array_elements(CASE WHEN jsonb_array_length(p_approvers) = 0 THEN '[{}]'::jsonb ELSE p_approvers END) a
$$;

-- As in 20270101120000_dispute_correspondence, with two more:
--   replaced: a newer version replaced the wording this notice was about, so it is never sent.
--   replaced_uncertain: the same, and a try had no result, so the old wording may have been delivered.
-- A try under way blocks a change (dispute_recipient_sending), so nobody is emailed about a version that is no longer
-- the latest. 'sent' comes first, so a person who was told is never claimed again.
CREATE OR REPLACE FUNCTION dispute_recipient_status(p_recipient uuid, p_at timestamptz) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id AND n.state = 'sent') THEN 'sent'
    WHEN EXISTS (SELECT 1 FROM "DisputeNoticeResolution" x WHERE x.recipient_id = r.id) THEN 'resolved'
    WHEN c.id IS NOT NULL AND NOT c.done AND p_at < c.at + interval '5 minutes' THEN 'sending'
    WHEN r.change_id IS DISTINCT FROM dispute_update_current(r.correspondence_id)
      THEN CASE WHEN dispute_recipient_uncertain(r.id) THEN 'replaced_uncertain' ELSE 'replaced' END
    WHEN r.portal_user_id IS NULL THEN 'nobody'
    WHEN dispute_approver_active(r.customer_id, r.portal_user_id, p_at) IS NOT TRUE
      THEN CASE WHEN c.id IS NOT NULL AND NOT c.done THEN 'interrupted_inactive' ELSE 'inactive' END
    WHEN c.id IS NULL THEN 'not_sent'
    WHEN c.done THEN 'failed'
    ELSE 'interrupted'
  END
  FROM "DisputeNoticeRecipient" r
  LEFT JOIN LATERAL (
    SELECT k.id, k.at, EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.claim_id = k.id) AS done
    FROM "DisputeNoticeClaim" k WHERE k.recipient_id = r.id ORDER BY k.at DESC, k.id DESC LIMIT 1
  ) c ON true
  WHERE r.id = p_recipient
$$;

-- As before, over every version, each person with the version they were told about. Only the latest is outstanding.
CREATE OR REPLACE FUNCTION dispute_update_recipients(p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', r.id, 'version', COALESCE(ch.version, 0), 'email', u.email, 'status', x.status,
    'can_send', x.status IN ('not_sent', 'failed', 'interrupted'),
    'reached', dispute_recipient_reached(r.id),
    'outstanding', x.status NOT IN ('sent', 'resolved', 'replaced', 'replaced_uncertain') AND (r.portal_user_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM "DisputeNoticeRecipient" o WHERE o.correspondence_id = r.correspondence_id AND o.change_id IS NOT DISTINCT FROM r.change_id AND o.portal_user_id IS NOT NULL)),
    'error', (SELECT n.error FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id ORDER BY n.at DESC, n.id DESC LIMIT 1),
    'at', COALESCE((SELECT max(n.at) FROM "DisputeCustomerNotice" n WHERE n.recipient_id = r.id), r.at),
    'resolution', (SELECT jsonb_build_object('note', z.note, 'by', z.staff_name, 'at', z.at) FROM "DisputeNoticeResolution" z WHERE z.recipient_id = r.id)
  ) ORDER BY ch.version DESC NULLS LAST, u.email NULLS FIRST, r.id), '[]'::jsonb)
  FROM "DisputeNoticeRecipient" r
  LEFT JOIN "PortalUser" u ON u.id = r.portal_user_id
  LEFT JOIN "DisputeUpdateChange" ch ON ch.id = r.change_id
  CROSS JOIN LATERAL (SELECT dispute_recipient_status(r.id, p_at) AS status) x
  WHERE r.correspondence_id = p_correspondence
$$;

-- As before, for the latest version only.
CREATE OR REPLACE FUNCTION dispute_update_addable(p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('portal_user_id', u.id, 'email', u.email) ORDER BY u.email, u.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c
  JOIN "PortalUser" u ON u.customer_id = c.customer_id
  WHERE c.id = p_correspondence
    AND dispute_approver_active(c.customer_id, u.id, p_at) IS TRUE
    AND EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" r WHERE r.correspondence_id = c.id AND r.change_id IS NOT DISTINCT FROM dispute_update_current(c.id))
    AND NOT EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" r WHERE r.correspondence_id = c.id AND r.change_id IS NOT DISTINCT FROM dispute_update_current(c.id)
                    AND (r.portal_user_id = u.id OR dispute_recipient_status(r.id, p_at) NOT IN ('nobody', 'inactive', 'interrupted_inactive')))
$$;

-- ---------------------------------------------------------------------------
-- 3. Writers.
-- ---------------------------------------------------------------------------
-- As in 20270101120000_dispute_correspondence, with p_tell (staff ticked "Also tell the customer" and confirmed the
-- preview) and p_approvers (the list that preview showed). The old app's 15 arguments still resolve here, with
-- p_tell false. outcome approvers_changed: the list differs, and nothing is written. p_check runs every check and
-- writes nothing: outcome ready means it would be recorded. The app asks before it copies the saved email.
DROP FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, boolean, text, text);
CREATE FUNCTION record_dispute_correspondence(
  p_customer uuid,
  p_package uuid,
  p_attempt uuid,
  p_kind text,
  p_received_on date,
  p_from text,
  p_subject text,
  p_summary text,
  p_evidence jsonb,
  p_customer_update text,
  p_customer_action text,
  p_customer_due_on date,
  p_second boolean,
  p_sub text,
  p_name text,
  p_tell boolean DEFAULT false,
  p_approvers jsonb DEFAULT NULL,
  p_check boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  p "DisputePackage"%ROWTYPE;
  a "DisputeSendAttempt"%ROWTYPE;
  v_today date;
  v_from text;
  v_subject text;
  v_summary text;
  v_update text;
  v_action text;
  v_approvers jsonb;
  v_first uuid;
  v_same uuid;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_kind IS NULL OR p_kind NOT IN ('carrier_reply', 'bounce', 'delivery_delay', 'documents_requested', 'auto_reply', 'other') THEN
    RAISE EXCEPTION 'Choose what came back.';
  END IF;
  -- The app before this migration sends neither argument, so it can record an email but never a customer update.
  IF p_tell IS NOT TRUE AND num_nonnulls(NULLIF(btrim(p_customer_update), ''), NULLIF(btrim(p_customer_action), ''), p_customer_due_on) > 0 THEN
    RAISE EXCEPTION 'Nothing was recorded. A customer update needs "Also tell the customer" and a review first. Reload this page.';
  END IF;
  v_from := dispute_staff_text(p_from, 3, 320, 'Enter the address it came from.');
  v_subject := dispute_staff_text(p_subject, 1, 500, 'Enter the email''s subject, up to 500 characters.');
  v_summary := dispute_staff_text(p_summary, 3, 2000, 'Say in 3 to 2,000 characters what it says.');
  v_update := dispute_staff_text(p_customer_update, 0, 1000, 'Keep the customer update to 1,000 characters.');
  v_action := dispute_staff_text(p_customer_action, 0, 500, 'Keep the requested action to 500 characters.');
  IF (v_update IS NOT NULL AND char_length(v_update) < 3) OR (v_action IS NOT NULL AND char_length(v_action) < 3) THEN
    RAISE EXCEPTION 'Write the customer update and action in at least 3 characters.';
  END IF;
  IF v_action IS NOT NULL AND v_update IS NULL THEN
    RAISE EXCEPTION 'Write the customer update that goes with the requested action.';
  END IF;
  IF p_tell AND v_update IS NULL THEN
    RAISE EXCEPTION 'Write the update for the customer, or untick "Also tell the customer".';
  END IF;
  IF p_customer_due_on IS NOT NULL AND v_action IS NULL THEN
    RAISE EXCEPTION 'A due date needs a requested action.';
  END IF;

  SELECT * INTO p FROM "DisputePackage" WHERE id = p_package AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That package was not found.';
  END IF;
  PERFORM dispute_send_locks(p_customer, p.id);
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM "DisputeSendAttempt" x
    WHERE x.id = p_attempt AND x.customer_id = p_customer AND x.communication_id = p.communication_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That send does not belong to this dispute.';
    END IF;
    IF a.package_id IS DISTINCT FROM p.id THEN
      RAISE EXCEPTION 'That send was made from another package of this dispute. Record it there.';
    END IF;
    IF a.state = 'failed' THEN
      RAISE EXCEPTION 'SES refused that send, so nothing can have come back from it.';
    END IF;
  ELSE
    IF p_kind = 'bounce' THEN
      RAISE EXCEPTION 'Choose the send that bounced.';
    END IF;
    SELECT * INTO a FROM "DisputeSendAttempt" x WHERE x.package_id = p.id AND x.state <> 'failed'
    ORDER BY x.started_at DESC, x.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This dispute was not sent, so nothing can have come back.';
    END IF;
  END IF;
  IF dispute_submission_written(p_customer, a.submission_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Confirm the send first, then record what came back.';
  END IF;
  IF jsonb_typeof(p_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Upload the saved email.';
  END IF;

  -- The same file on this dispute already. Before the day checks: a retry after midnight is still the same email.
  SELECT c.id INTO v_first FROM "DisputeCorrespondence" c
  WHERE c.communication_id = p.communication_id AND c.evidence_sha256 = p_evidence->>'sha256' AND c.duplicate_of IS NULL;
  IF v_first IS NOT NULL THEN
    SELECT c.id INTO v_same FROM "DisputeCorrespondence" c
    WHERE c.communication_id = p.communication_id AND c.evidence_sha256 = p_evidence->>'sha256'
      AND (c.package_id, c.attempt_id, c.kind, c.received_on, c.from_address, c.subject, c.summary, c.customer_update, c.customer_action, c.customer_due_on)
          IS NOT DISTINCT FROM (p.id, p_attempt, p_kind, p_received_on, v_from, v_subject, v_summary, v_update, v_action, p_customer_due_on)
    ORDER BY c.recorded_at, c.id LIMIT 1;
    IF v_same IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'existing', 'id', v_same, 'record', dispute_correspondence_summary(v_same));
    ELSIF p_second IS NOT TRUE THEN
      RETURN jsonb_build_object('outcome', 'duplicate', 'id', v_first, 'record', dispute_correspondence_summary(v_first));
    END IF;
  END IF;

  v_today := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
  IF p_received_on IS NULL OR p_received_on > v_today OR p_received_on < (a.started_at AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'Enter the day it arrived: from the day of the send to today.';
  END IF;
  IF p_customer_due_on IS NOT NULL AND p_customer_due_on < v_today THEN
    RAISE EXCEPTION 'The customer''s due date is in the past.';
  END IF;

  -- Under the customer's lock: whoever would be told is exactly whom staff saw.
  IF p_tell THEN
    v_approvers := dispute_active_approvers(p_customer, clock_timestamp());
    IF p_approvers IS DISTINCT FROM v_approvers THEN
      RETURN jsonb_build_object('outcome', 'approvers_changed');
    END IF;
  END IF;
  IF p_check THEN
    RETURN jsonb_build_object('outcome', 'ready');
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_correspondence_recorded', jsonb_build_object(
    'package_id', p.id, 'communication_id', p.communication_id, 'submission_id', a.submission_id, 'attempt_id', p_attempt,
    'kind', p_kind, 'received_on', p_received_on, 'evidence_sha256', p_evidence->>'sha256',
    'customer_update', v_update IS NOT NULL, 'duplicate_of', v_first, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCorrespondence" (
    customer_id, invoice_id, communication_id, package_id, submission_id, attempt_id, kind, received_on, from_address,
    subject, summary, bounced_email, evidence_key, evidence_version_id, evidence_sha256, evidence_bytes, evidence_type,
    customer_update, customer_action, customer_due_on, duplicate_of, recorded_by_sub, recorded_by_name, audit_event_id
  ) VALUES (
    p_customer, p.invoice_id, p.communication_id, p.id, a.submission_id, p_attempt, p_kind, p_received_on, v_from,
    v_subject, v_summary, CASE WHEN p_kind = 'bounce' THEN a.recipient_email END, p_evidence->>'key', p_evidence->>'version_id',
    p_evidence->>'sha256', (p_evidence->>'bytes')::integer, p_evidence->>'type',
    v_update, v_action, p_customer_due_on, v_first, btrim(p_sub), btrim(p_name), v_event
  ) RETURNING id INTO v_id;

  IF p_tell THEN
    PERFORM dispute_add_update_recipients(p_customer, v_id, NULL, v_approvers, p_sub, p_name, v_event);
  END IF;
  RETURN jsonb_build_object('outcome', 'recorded', 'id', v_id, 'record', dispute_correspondence_summary(v_id));
END;
$$;

-- Writes the next version of the update on one recorded email. p_version: the version staff saw. The email record,
-- its bounce, the address and the dispute are not touched.
-- Returns { outcome, version }. changed: written, with the people it is for in the same transaction. existing: this
-- same change by the same person is already the latest (a double click); nothing is written. approvers_changed: the
-- people to email are not the ones staff saw; nothing is written.
CREATE FUNCTION change_dispute_update(
  p_customer uuid,
  p_correspondence uuid,
  p_version integer,
  p_kind text,
  p_update text,
  p_action text,
  p_due_on date,
  p_reason text,
  p_notify boolean,
  p_approvers jsonb,
  p_sub text,
  p_name text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c "DisputeCorrespondence"%ROWTYPE;
  h "DisputeUpdateChange"%ROWTYPE;
  v record;
  v_update text;
  v_action text;
  v_reason text;
  v_approvers jsonb;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_kind IS NULL OR p_kind NOT IN ('written', 'corrected', 'withdrawn') OR p_notify IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'That change is not valid. Reload.';
  END IF;
  IF p_kind = 'withdrawn' THEN
    IF num_nonnulls(p_update, p_action, p_due_on) > 0 THEN
      RAISE EXCEPTION 'A withdrawal has no wording.';
    END IF;
  ELSE
    v_update := dispute_staff_text(p_update, 3, 1000, 'Write the update for the customer in 3 to 1,000 characters.');
    v_action := dispute_staff_text(p_action, 0, 500, 'Keep the requested action to 500 characters.');
    IF v_action IS NOT NULL AND char_length(v_action) < 3 THEN
      RAISE EXCEPTION 'Write the requested action in at least 3 characters.';
    END IF;
    IF p_due_on IS NOT NULL AND v_action IS NULL THEN
      RAISE EXCEPTION 'A due date needs a requested action.';
    END IF;
  END IF;
  IF p_kind <> 'written' THEN
    v_reason := dispute_staff_text(p_reason, 3, 500, 'Say why, for staff only, in 3 to 500 characters.');
  END IF;

  -- The same first lock as claim_dispute_notice, add_dispute_notice_recipient and every approver change.
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT * INTO c FROM "DisputeCorrespondence" WHERE id = p_correspondence AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That email was not found.';
  END IF;
  SELECT * INTO h FROM "DisputeUpdateChange" WHERE id = dispute_update_current(c.id);
  IF h.version = p_version + 1 AND h.changed_by_sub = btrim(p_sub)
     AND (h.kind, h.customer_update, h.customer_action, h.customer_due_on, h.reason, h.notify)
         IS NOT DISTINCT FROM (p_kind, v_update, v_action, p_due_on, v_reason, p_notify) THEN
    RETURN jsonb_build_object('outcome', 'existing', 'version', h.version);
  END IF;
  IF dispute_update_version(c.id) <> p_version THEN
    RAISE EXCEPTION 'Someone changed this update since you opened it. Nothing was saved. Reload.';
  END IF;

  SELECT * INTO v FROM dispute_update_versions(c.id) x WHERE x.latest;
  IF p_kind = 'written' AND v.customer_update IS NOT NULL THEN
    RAISE EXCEPTION 'This email already has a customer update. Correct or withdraw it.';
  ELSIF p_kind <> 'written' AND v.customer_update IS NULL THEN
    RAISE EXCEPTION 'This email has no customer update to change. Reload.';
  ELSIF p_kind = 'corrected' AND (v.customer_update, v.customer_action, v.customer_due_on) IS NOT DISTINCT FROM (v_update, v_action, p_due_on) THEN
    RAISE EXCEPTION 'Nothing changed in the update.';
  END IF;
  -- A correction may keep a due date that has passed; a new date must be today or later.
  IF p_due_on < (clock_timestamp() AT TIME ZONE 'America/New_York')::date
     AND (p_kind = 'corrected' AND p_due_on IS NOT DISTINCT FROM v.customer_due_on) IS NOT TRUE THEN
    RAISE EXCEPTION 'The customer''s due date is in the past.';
  END IF;
  IF EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" r WHERE r.correspondence_id = c.id AND dispute_recipient_sending(r.id, clock_timestamp())) THEN
    RAISE EXCEPTION 'A notice about this update is being sent now. Nothing was saved. Try again in a few minutes.';
  END IF;
  IF p_notify THEN
    v_approvers := dispute_active_approvers(p_customer, clock_timestamp());
    IF p_approvers IS DISTINCT FROM v_approvers THEN
      RETURN jsonb_build_object('outcome', 'approvers_changed');
    END IF;
  END IF;

  -- No wording and no reason in the audit log.
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_update_' || p_kind, jsonb_build_object(
    'package_id', c.package_id, 'correspondence_id', c.id, 'version', p_version + 1, 'notify', p_notify, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeUpdateChange" (customer_id, correspondence_id, version, kind, customer_update, customer_action, customer_due_on, reason, notify, changed_by_sub, changed_by_name, audit_event_id)
  VALUES (p_customer, c.id, p_version + 1, p_kind, v_update, v_action, p_due_on, v_reason, p_notify, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  IF p_notify THEN
    PERFORM dispute_add_update_recipients(p_customer, c.id, v_id, v_approvers, p_sub, p_name, v_event);
  END IF;
  RETURN jsonb_build_object('outcome', 'changed', 'version', p_version + 1);
END;
$$;

-- As before, with the kind and the due date of the recipient's own version. A replaced one is never claimed.
CREATE OR REPLACE FUNCTION claim_dispute_notice(p_customer uuid, p_recipient uuid, p_actor text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status text;
  v_event uuid;
  v_claim uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM "DisputeNoticeRecipient" WHERE id = p_recipient AND customer_id = p_customer) THEN
    RAISE EXCEPTION 'That notice was not found.';
  END IF;
  v_status := dispute_recipient_status(p_recipient, clock_timestamp());
  IF (v_status IN ('not_sent', 'failed', 'interrupted')) IS NOT TRUE THEN
    RETURN jsonb_build_object('status', v_status);
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_claimed', jsonb_build_object('recipient_id', p_recipient, 'was', v_status))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeClaim" (customer_id, recipient_id, actor, audit_event_id)
  VALUES (p_customer, p_recipient, btrim(p_actor), v_event) RETURNING id INTO v_claim;
  RETURN (
    SELECT jsonb_build_object(
      'status', 'claimed', 'claim_id', v_claim, 'email', u.email, 'package_id', c.package_id,
      'kind', dispute_notice_kind(r.id), 'due_on', CASE WHEN r.change_id IS NULL THEN c.customer_due_on ELSE ch.customer_due_on END)
    FROM "DisputeNoticeRecipient" r
    JOIN "DisputeCorrespondence" c ON c.id = r.correspondence_id
    LEFT JOIN "DisputeUpdateChange" ch ON ch.id = r.change_id
    JOIN "PortalUser" u ON u.id = r.portal_user_id
    WHERE r.id = p_recipient
  );
END;
$$;

-- As before. A result that comes late is saved for the version its claim was about, whatever the latest is.
CREATE OR REPLACE FUNCTION record_dispute_update_notice(
  p_customer uuid,
  p_claim uuid,
  p_email text,
  p_state text,
  p_ses_message_id text,
  p_error text,
  p_actor text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  r "DisputeNoticeRecipient"%ROWTYPE;
  c "DisputeCorrespondence"%ROWTYPE;
  v_kind text;
  v_event uuid;
  v_id uuid;
BEGIN
  IF p_actor IS NULL OR char_length(btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'A notice needs an actor.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  SELECT x.* INTO r FROM "DisputeNoticeRecipient" x JOIN "DisputeNoticeClaim" k ON k.recipient_id = x.id
  WHERE k.id = p_claim AND k.customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That notice was not found.';
  END IF;
  SELECT n.id INTO v_id FROM "DisputeCustomerNotice" n WHERE n.claim_id = p_claim;
  IF v_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM "DisputeCustomerNotice" n WHERE n.id = v_id AND n.state = p_state AND n.ses_message_id IS NOT DISTINCT FROM p_ses_message_id) THEN
      RETURN v_id;
    END IF;
    RAISE EXCEPTION 'That notice already has a result.';
  END IF;
  SELECT * INTO c FROM "DisputeCorrespondence" WHERE id = r.correspondence_id;
  v_kind := dispute_notice_kind(r.id);
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_actor), 'dispute_notice_' || p_state, jsonb_build_object(
    'package_id', c.package_id, 'correspondence_id', c.id, 'recipient_id', r.id, 'change_id', r.change_id, 'claim_id', p_claim, 'kind', v_kind,
    'portal_user_id', r.portal_user_id, 'ses_message_id', p_ses_message_id, 'error', left(p_error, 200)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeCustomerNotice" (customer_id, package_id, correspondence_id, recipient_id, claim_id, kind, portal_user_id, email, state, ses_message_id, error, actor, audit_event_id)
  VALUES (p_customer, c.package_id, c.id, r.id, p_claim, v_kind, r.portal_user_id, p_email, p_state, p_ses_message_id, left(p_error, 200), btrim(p_actor), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- As before, for the latest version, which must be the one staff saw. The old app sends no version and means the first.
DROP FUNCTION add_dispute_notice_recipient(uuid, uuid, uuid, text, text);
CREATE FUNCTION add_dispute_notice_recipient(p_customer uuid, p_correspondence uuid, p_portal_user uuid, p_sub text, p_name text, p_version integer DEFAULT 0) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF dispute_update_version(p_correspondence) IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'This update changed since you opened it. Nothing was sent. Reload.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "DisputeCorrespondence" c, jsonb_array_elements(dispute_update_addable(c.id, clock_timestamp())) a
    WHERE c.id = p_correspondence AND c.customer_id = p_customer AND a->>'portal_user_id' = p_portal_user::text
  ) THEN
    RAISE EXCEPTION 'That person cannot be added to this update. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_notice_recipient_added', jsonb_build_object(
    'correspondence_id', p_correspondence, 'portal_user_id', p_portal_user, 'staff_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "DisputeNoticeRecipient" (customer_id, correspondence_id, change_id, portal_user_id, added_by_sub, added_by_name, audit_event_id)
  VALUES (p_customer, p_correspondence, dispute_update_current(p_correspondence), p_portal_user, btrim(p_sub), btrim(p_name), v_event) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Readers.
-- ---------------------------------------------------------------------------
-- What a preview is built from: the dispute's reference, who would be emailed now, and the update as it stands.
-- p_correspondence is null while the email itself is not recorded yet. Null when it is not this customer's.
CREATE FUNCTION staff_dispute_update_basis(p_customer uuid, p_package uuid, p_correspondence uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'package_id', p.id, 'reference', p.reference, 'approvers', dispute_active_approvers(p.customer_id, p_at),
    'version', dispute_update_version(c.id),
    'shown_at', (SELECT v.shown_at FROM dispute_update_versions(c.id) v WHERE v.latest)
  )
  FROM "DisputePackage" p
  LEFT JOIN "DisputeCorrespondence" c ON c.id = p_correspondence AND c.package_id = p.id AND c.customer_id = p.customer_id
  WHERE p.id = p_package AND p.customer_id = p_customer AND (p_correspondence IS NULL OR c.id IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION dispute_portal_package_json(p_package uuid, p_at timestamptz, p_full boolean) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'id', p.id,
    'reference', p.reference,
    'invoice_number', i.invoice_number,
    'carrier', i.billing_party,
    'prepared_at', p.prepared_at,
    'state', dispute_package_state(p.id, p_at),
    'requested_amount', p.requested_amount,
    'requested_currency', p.requested_currency,
    'amount_state', p.amount_state
  ) || CASE WHEN p_full THEN jsonb_build_object(
    'subject', p.subject,
    'body', p.body,
    'recipient_email', p.recipient_email,
    'legal_name', p.legal_name_text,
    'deadline', jsonb_build_object('kind', p.deadline_kind, 'last_day', p.deadline_last_day,
                                   'time_zone', p.deadline_time_zone, 'cutoff_at', p.deadline_cutoff_at),
    'material_sha256', p.material_sha256,
    'attachments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', a.id, 'role', a.role, 'filename', a.filename, 'bytes', a.bytes) ORDER BY a.position)
      FROM "DisputePackageAttachment" a WHERE a.package_id = p.id
    ), '[]'::jsonb),
    'approval', (SELECT jsonb_build_object('email', x.email, 'at', x.at) FROM "DisputePackageApproval" x WHERE x.package_id = p.id),
    'change_request', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'note', x.note) FROM "DisputePackageChangeRequest" x WHERE x.package_id = p.id),
    'decline', (SELECT jsonb_build_object('email', x.email, 'at', x.at, 'reason', x.reason) FROM "DisputePackageDecline" x WHERE x.package_id = p.id),
    'withdrawal', (SELECT jsonb_build_object('email', x.email, 'by_staff', x.staff_sub IS NOT NULL, 'at', x.at,
                                             'after_send_started', dispute_withdrawal_after_send(x.id))
                   FROM "DisputePackageWithdrawal" x WHERE x.package_id = p.id),
    'send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                   FROM "DisputeSendAttempt" a WHERE a.package_id = p.id),
    'other_send_state', (SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at)))
                         FROM "DisputeSendAttempt" a WHERE a.communication_id = p.communication_id AND a.package_id <> p.id),
    -- The latest version of each update and nothing older. A withdrawn one keeps no words.
    'updates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'at', v.shown_at, 'state', CASE WHEN v.kind IN ('corrected', 'withdrawn') THEN v.kind ELSE 'current' END,
        'changed_at', CASE WHEN v.kind IN ('corrected', 'withdrawn') THEN v.at END,
        'update', v.customer_update, 'action', v.customer_action, 'due_on', v.customer_due_on
      ) ORDER BY v.shown_at DESC, c.id)
      FROM "DisputeCorrespondence" c CROSS JOIN LATERAL dispute_update_versions(c.id) v
      WHERE c.package_id = p.id AND v.latest
    ), '[]'::jsonb)
  ) ELSE '{}'::jsonb END
  FROM "DisputePackage" p
  JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
  WHERE p.id = p_package
$$;

-- As before, with every version of the update instead of the wording recorded with the email.
CREATE OR REPLACE FUNCTION dispute_staff_correspondence(p_package uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'kind', c.kind,
    'attempt_id', c.attempt_id,
    'received_on', c.received_on,
    'from', c.from_address,
    'subject', c.subject,
    'summary', c.summary,
    'bounced_email', c.bounced_email,
    'address_blocked', c.kind = 'bounce' AND dispute_address_bounced(c.customer_id, c.bounced_email),
    'latest_bounce', c.kind = 'bounce' AND dispute_latest_bounce(c.customer_id, c.bounced_email) = c.id,
    'address_verified', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                         WHERE r.correspondence_id = c.id AND r.kind = 'address_verified'),
    'dispute_handled', (SELECT jsonb_build_object('note', r.note, 'by', r.staff_name, 'at', r.at) FROM "DisputeBounceResolution" r
                        WHERE r.correspondence_id = c.id AND r.kind = 'dispute_handled'),
    'version', dispute_update_version(c.id),
    'versions', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'version', v.version, 'kind', v.kind, 'customer_update', v.customer_update, 'customer_action', v.customer_action,
        'customer_due_on', v.customer_due_on, 'reason', v.reason, 'notify', v.notify, 'by', v.by_name, 'at', v.at, 'latest', v.latest
      ) ORDER BY v.version DESC), '[]'::jsonb)
      FROM dispute_update_versions(c.id) v
    ),
    'by', c.recorded_by_name,
    'at', c.recorded_at,
    'duplicate_of', c.duplicate_of,
    'recipients', dispute_update_recipients(c.id, p_at),
    'addable', dispute_update_addable(c.id, p_at)
  ) ORDER BY c.recorded_at DESC, c.id), '[]'::jsonb)
  FROM "DisputeCorrespondence" c WHERE c.package_id = p_package
$$;

-- As in 20270101120000_dispute_correspondence. Notices: only the latest version of an update is listed, with its kind.
CREATE OR REPLACE FUNCTION staff_dispute_lists(p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_today date;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The dispute lists need a moment.';
  END IF;
  v_today := (p_at AT TIME ZONE 'America/New_York')::date;
  RETURN jsonb_build_object(
    'follow_ups', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'type', x.type, 'id', x.id, 'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', x.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'due_on', x.due_on, 'text', x.text,
        'address_blocked', x.type = 'bounce' AND dispute_address_bounced(x.customer_id, x.text),
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', dispute_deadline_state(p.deadline_cutoff_at, p_at)
      ) ORDER BY x.due_on, x.id)
      FROM (
        SELECT 'next_action' AS type, n.id, n.customer_id, n.invoice_id, n.communication_id, NULL::uuid AS package_id, n.follow_up_on AS due_on, n.action AS text
        FROM "DisputeNextAction" n
        WHERE n.follow_up_on <= v_today
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextAction" s WHERE s.supersedes_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM "DisputeNextActionDone" d WHERE d.next_action_id = n.id)
        UNION ALL
        SELECT 'bounce', b.id, b.customer_id, b.invoice_id, b.communication_id, b.package_id, b.received_on, b.bounced_email
        FROM "DisputeCorrespondence" b
        WHERE b.kind = 'bounce'
          AND NOT EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = b.id AND r.kind = 'dispute_handled')
      ) x
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = x.invoice_id AND i.customer_id = x.customer_id
      -- A bounce's own package; for a follow-up the dispute's sent package, else its newest.
      LEFT JOIN LATERAL (
        SELECT q.deadline_cutoff_at FROM "DisputePackage" q
        WHERE q.communication_id = x.communication_id AND (x.package_id IS NULL OR q.id = x.package_id)
        ORDER BY dispute_send_started(q.id) DESC, q.prepared_at DESC, q.id DESC LIMIT 1
      ) p ON true
    ), '[]'::jsonb),
    'uncertain', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'customer_id', a.customer_id, 'customer', cu.display_name, 'invoice_id', a.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party, 'reference', p.reference,
        'recipient_email', a.recipient_email, 'started_at', a.started_at, 'confirmed', x.confirmed,
        'cutoff_at', p.deadline_cutoff_at, 'deadline_state', x.deadline
      ) ORDER BY x.confirmed, x.deadline <> 'close', p.deadline_cutoff_at NULLS LAST, a.started_at, a.id)
      FROM "DisputeSendAttempt" a
      JOIN "DisputePackage" p ON p.id = a.package_id
      JOIN "Customer" cu ON cu.id = a.customer_id
      JOIN "Invoice" i ON i.id = a.invoice_id AND i.customer_id = a.customer_id
      CROSS JOIN LATERAL (SELECT dispute_submission_written(a.customer_id, a.submission_id) AS confirmed,
                                 dispute_deadline_state(p.deadline_cutoff_at, p_at) AS deadline) x
      WHERE dispute_attempt_effective_state(a.state, a.started_at, p_at) = 'outcome_unknown'
    ), '[]'::jsonb),
    'notices', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'notice_id', x.notice_id, 'claim_id', x.claim_id, 'recipient_id', x.recipient_id, 'status', x.status, 'kind', x.kind,
        'correspondence_id', x.correspondence_id, 'package_id', x.package_id, 'portal_user_id', x.portal_user_id,
        'email', x.email, 'error', x.error, 'at', x.at, 'can_send', x.can_send, 'reached', x.reached, 'addable', x.addable, 'version', x.version,
        'customer_id', x.customer_id, 'customer', cu.display_name, 'invoice_id', p.invoice_id,
        'invoice_number', i.invoice_number, 'carrier', i.billing_party
      ) ORDER BY x.at, x.notice_id, x.claim_id, x.recipient_id)
      FROM (
        -- One row per approver and package: the failed notice, or the try that has no result.
        SELECT n.id AS notice_id, k.id AS claim_id, NULL::text AS recipient_id, z.state->>'status' AS status, 'approval_requested' AS kind,
               NULL::uuid AS correspondence_id, q.package_id, q.portal_user_id, u.email, n.error, COALESCE(k.at, n.at) AS at, q.customer_id,
               z.state->>'status' <> 'sending' AND dispute_approver_active(q.customer_id, q.portal_user_id, p_at) AS can_send, '[]'::jsonb AS addable, 0 AS version, false AS reached
        FROM (
          SELECT f.customer_id, f.package_id, f.portal_user_id FROM "DisputeCustomerNotice" f WHERE f.kind = 'approval_requested' AND f.state = 'failed'
          UNION SELECT c.customer_id, c.package_id, c.portal_user_id FROM "DisputeApprovalNoticeClaim" c
        ) q
        JOIN "PortalUser" u ON u.id = q.portal_user_id
        CROSS JOIN LATERAL (SELECT dispute_approval_notice_state(q.package_id, q.portal_user_id, p_at) AS state) z
        LEFT JOIN "DisputeApprovalNoticeClaim" k ON k.id = (z.state->>'claim_id')::uuid
        LEFT JOIN "DisputeCustomerNotice" n ON k.id IS NULL AND n.id = (z.state->>'notice_id')::uuid
        WHERE z.state->>'status' IN ('failed', 'sending', 'interrupted')
        UNION ALL
        SELECT NULL, NULL, r->>'id', r->>'status', dispute_notice_kind((r->>'id')::uuid), c.id, c.package_id,
               NULL, r->>'email', r->>'error', (r->>'at')::timestamptz, c.customer_id, (r->>'can_send')::boolean, dispute_update_addable(c.id, p_at), (r->>'version')::integer, (r->>'reached')::boolean
        FROM "DisputeCorrespondence" c, jsonb_array_elements(dispute_update_recipients(c.id, p_at)) r
        WHERE (r->>'outstanding')::boolean
      ) x
      JOIN "DisputePackage" p ON p.id = x.package_id
      JOIN "Customer" cu ON cu.id = x.customer_id
      JOIN "Invoice" i ON i.id = p.invoice_id AND i.customer_id = p.customer_id
    ), '[]'::jsonb),
    'authorizations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'customer_id', x.id, 'customer', x.display_name, 'state', x.auth->>'state', 'valid_until', x.auth->>'valid_until',
        'open_disputes', x.open_disputes
      ) ORDER BY (x.auth->>'state') IN ('current', 'not_yet_valid'), x.auth->>'valid_until', x.display_name, x.id)
      FROM (
        SELECT cu.id, cu.display_name, customer_authorization_state(cu.id, p_at) AS auth, (
          SELECT count(DISTINCT o.invoice_id) FROM (
            SELECT s.invoice_id FROM "FindingStatus" s
            WHERE s.customer_id = cu.id
              AND (s.status = 'disputed' OR (s.status IN ('accepted', 'realized') AND finding_realized_net(cu.id, s.id) < s.agreed_amount))
            UNION ALL
            SELECT a.invoice_id FROM "DisputeSendAttempt" a
            WHERE a.customer_id = cu.id AND a.state IN ('sending', 'outcome_unknown')
              AND dispute_submission_written(a.customer_id, a.submission_id) IS NOT TRUE
          ) o
        ) AS open_disputes
        FROM "Customer" cu WHERE cu.kind = 'customer' AND customer_authorization_id(cu.id) IS NOT NULL
      ) x
      WHERE ((x.auth->>'state') IN ('current', 'not_yet_valid') AND (x.auth->>'valid_until')::date <= v_today + 30)
         OR ((x.auth->>'state') NOT IN ('current', 'not_yet_valid') AND x.open_disputes > 0)
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION sample_purge_empty_tables() RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT ARRAY[
    'PortalUser', 'PortalUpload', 'LedgerEntry', 'FeeInvoice', 'Case', 'CaseLine', 'Submission',
    'FindingAuthorization', 'FindingSubmission', 'FindingDelivery', 'CarrierDisputeContact', 'DisputeCommunication',
    'DisputeDraftVersion', 'DisputeDraftFinding', 'DisputeDraftEvidence', 'DisputeDraftAttachment',
    'DisputeDraftAttachmentFinding', 'DisputeDraftEvent', 'Evidence', 'EvidenceTrip', 'InvoiceUnpaid',
    -- D3a-1 (20261219120000_dispute_representation): its writers lock a kind = 'customer' row, and prospect_refused
    -- guards every table. CarrierRepresentationEvidence.audit_customer_id is not counted here; its RESTRICT key
    -- stops the Customer delete, so a prospect with such a row fails its purge step and nothing is deleted.
    'CustomerLegalName', 'CustomerAuthorization', 'CustomerAuthorizationRevocation', 'DisputeApprover',
    'DisputeApproverRemoval', 'CarrierRepresentationEvidence', 'CarrierRepresentation',
    -- D3a-2 (20261226120000_dispute_packages).
    'DisputeRecipientSelection', 'DisputePackage', 'DisputePackageFinding', 'DisputePackageAttachment',
    'DisputePackageApproval', 'DisputePackageChangeRequest', 'DisputePackageDecline', 'DisputePackageWithdrawal',
    'DisputePackageLapse', 'DisputeCustomerNotice',
    -- E3b-1b (20261227120000_sample_conversion).
    'ReportExportLocation',
    -- D3a-3 (20261229120000_dispute_sending).
    'DisputeSendAttempt', 'DisputeResendAcknowledgment', 'DisputeSendEvidence',
    -- D3a-4a (20270101120000_dispute_correspondence).
    'DisputeCorrespondence', 'DisputeBounceResolution', 'DisputeNextAction', 'DisputeNextActionDone',
    'DisputeNoticeRecipient', 'DisputeNoticeClaim', 'DisputeApprovalNoticeClaim', 'DisputeNoticeResolution',
    -- Changes to a customer update (this migration).
    'DisputeUpdateChange'
  ]::text[]
$fn$;

-- ---------------------------------------------------------------------------
-- 5. Grants.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION dispute_update_current(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_update_version(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_update_versions(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_notice_kind(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_uncertain(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_reached(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_recipient_sending(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_active_approvers(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_add_update_recipients(uuid, uuid, uuid, jsonb, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, boolean, text, text, boolean, jsonb, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION change_dispute_update(uuid, uuid, integer, text, text, text, date, text, boolean, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION add_dispute_notice_recipient(uuid, uuid, uuid, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_update_basis(uuid, uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_dispute_correspondence(uuid, uuid, uuid, text, date, text, text, text, jsonb, text, text, date, boolean, text, text, boolean, jsonb, boolean) TO dd_app;
GRANT EXECUTE ON FUNCTION change_dispute_update(uuid, uuid, integer, text, text, text, date, text, boolean, jsonb, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION add_dispute_notice_recipient(uuid, uuid, uuid, text, text, integer) TO dd_app;
GRANT EXECUTE ON FUNCTION staff_dispute_update_basis(uuid, uuid, uuid, timestamptz) TO dd_app;
