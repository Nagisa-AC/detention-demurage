-- D1a, review round 1. Fixes to 20261216120000_dispute_drafts. Apply both before merging.
--
--   1. dispute_money_check reads the printed total only from the canonical stored value, and the requested
--      amount can never exceed what the R3, R4 and R5 findings add up to.
--   2. dispute_contact_resolution tells a missing invoice contact from an ambiguous one. More than one address
--      on the invoice, or one that cannot be read whole, selects nothing: not even a directory contact.
--   3. dispute_draft_status takes the template version in use. A version from another template is stale at once.
--   4. Draft text: targeted checks for unresolved placeholders replace the ban on every bracket; a subject may
--      hold neither a line feed nor a carriage return.
--   5. record_carrier_dispute_contact refuses a biller that is not an ocean carrier or NVOCC.
--
-- No table or column is added. No draft row exists yet, so the constraint change touches no data.
-- No worker change.

-- ---------------------------------------------------------------------------
-- 1. Addresses printed on the invoice.
-- ---------------------------------------------------------------------------

-- Reads the email addresses in a reviewed dispute_contact value. The text is cut into tokens at white space
-- and at , ; < > ( ) [ ] " ' |. A token with an @ must be one whole address (after a leading "mailto:" and a
-- trailing full stop are removed). Nothing is ever taken from inside a token, so "a@b@line.com",
-- "Email:ar@line.com" or "ops@line.com/disputes" are reported as unsupported, never read as a shorter address.
CREATE FUNCTION dispute_invoice_emails(p_text text) RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_token text;
  v_emails text[] := ARRAY[]::text[];
  v_unsupported boolean := false;
BEGIN
  FOR v_token IN SELECT t FROM regexp_split_to_table(COALESCE(p_text, ''), '[\s,;<>()\[\]"''|]+') AS t LOOP
    CONTINUE WHEN position('@' IN v_token) = 0;
    v_token := regexp_replace(v_token, '^mailto:', '', 'i');
    v_token := regexp_replace(v_token, '\.+$', '');
    IF char_length(v_token) <= 254
       AND v_token ~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$'
       AND v_token !~ '(^\.|\.\.|\.@|@-|-\.|\.-)' THEN
      IF NOT (lower(v_token) = ANY (v_emails)) THEN
        v_emails := array_append(v_emails, lower(v_token));
      END IF;
    ELSE
      v_unsupported := true;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('emails', to_jsonb(v_emails), 'unsupported', v_unsupported);
END;
$$;

-- Where the dispute goes. invoice_contact says what the reviewed invoice gives:
--   none         no reviewed dispute contact on the invoice. A directory contact may be used.
--   no_email     reviewed text with no address in it (a phone number, say). A directory contact may be used.
--   one_email    exactly one address. It is used, and a differing directory row becomes a note.
--   ambiguous    more than one address. Nothing is selected.
--   unsupported  something that looks like an address but is not a whole one. Nothing is selected.
-- For ambiguous and unsupported, invoice_emails and the directory rows are kept as candidates and
-- needs_confirmation is true. D1a selects nothing for them; a person confirms the recipient in a later step.
CREATE OR REPLACE FUNCTION dispute_contact_resolution(p_customer uuid, p_invoice uuid, p_party text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_contact "ElementValue"%ROWTYPE;
  v_link "ElementValue"%ROWTYPE;
  v_biller uuid;
  v_emails text[] := ARRAY[]::text[];
  v_read jsonb;
  v_invoice_contact text := 'none';
  v_invoice_email text;
  v_candidates jsonb := '[]'::jsonb;
  v_history jsonb := '[]'::jsonb;
  v_all jsonb;
  v_destinations integer;
  v_limited integer;
  v_notes text[] := ARRAY[]::text[];
  v_pick jsonb;
  v_element jsonb := NULL;
  v_link_out jsonb := NULL;
BEGIN
  SELECT * INTO v_contact FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = 'dispute_contact';
  SELECT * INTO v_link FROM "ElementValue"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND element_key = 'dispute_info_link';

  IF v_contact.id IS NOT NULL THEN
    v_element := jsonb_build_object(
      'state', v_contact.state, 'verification_status', v_contact.verification_status,
      'field_version', v_contact.field_version, 'page', v_contact.page
    );
    IF dispute_element_reviewed(v_contact.state, v_contact.verification_status) IS TRUE THEN
      v_read := dispute_invoice_emails(COALESCE(v_contact.value, v_contact.text, ''));
      SELECT COALESCE(array_agg(e ORDER BY e), ARRAY[]::text[]) INTO v_emails FROM jsonb_array_elements_text(v_read->'emails') e;
      IF (v_read->>'unsupported')::boolean THEN
        -- Something on the invoice looks like an address but is not one this function can read whole.
        v_invoice_contact := 'unsupported';
        v_notes := array_append(v_notes, 'invoice_contact_unsupported');
      ELSIF cardinality(v_emails) = 1 THEN
        v_invoice_contact := 'one_email';
        v_invoice_email := v_emails[1];
      ELSIF cardinality(v_emails) > 1 THEN
        v_invoice_contact := 'ambiguous';
        v_notes := array_append(v_notes, 'invoice_contact_ambiguous');
      ELSIF btrim(COALESCE(v_contact.value, v_contact.text, '')) <> '' THEN
        v_invoice_contact := 'no_email';
        v_notes := array_append(v_notes, 'invoice_contact_no_email');
      END IF;
    END IF;
  END IF;
  IF v_link.id IS NOT NULL AND dispute_element_reviewed(v_link.state, v_link.verification_status) IS TRUE THEN
    v_link_out := jsonb_build_object(
      'text', COALESCE(v_link.value, v_link.text), 'page', v_link.page, 'field_version', v_link.field_version
    );
  END IF;

  SELECT b.id INTO v_biller FROM "Biller" b WHERE b.customer_id = p_customer AND b.party_id = p_party;
  IF v_biller IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(c.id ORDER BY c.id), '[]'::jsonb) INTO v_history
    FROM "CarrierDisputeContact" c WHERE c.customer_id = p_customer AND c.biller_id = v_biller;
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', c.id, 'channel', c.channel, 'email', c.email, 'portal_url', c.portal_url,
             'scope', c.scope, 'scope_note', c.scope_note, 'source_ref', c.source_ref,
             'verified_at', c.verified_at, 'verified_by_name', c.verified_by_name
           ) ORDER BY c.id), '[]'::jsonb)
    INTO v_candidates
    FROM "CarrierDisputeContact" c
    WHERE c.customer_id = p_customer AND c.biller_id = v_biller AND c.retired = false
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
  END IF;

  SELECT COALESCE(jsonb_agg(c ORDER BY c->>'id'), '[]'::jsonb) INTO v_all
  FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'all_invoices';
  SELECT count(DISTINCT concat_ws('|', c->>'channel', lower(c->>'email'), c->>'portal_url')) INTO v_destinations
  FROM jsonb_array_elements(v_all) c;
  SELECT count(*) INTO v_limited FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'limited';
  IF v_limited > 0 THEN
    v_notes := array_append(v_notes, 'limited_scope_candidates');
  END IF;

  IF v_invoice_email IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_all) c
      WHERE NOT (c->>'channel' = 'email' AND lower(c->>'email') = v_invoice_email)
    ) THEN
      v_notes := array_append(v_notes, 'directory_differs');
    END IF;
    RETURN jsonb_build_object(
      'channel', 'email', 'recipient_email', v_invoice_email, 'portal_url', NULL,
      'source', 'invoice', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  -- The invoice names more than one address, or one that cannot be read whole. The directory must not decide
  -- for it: nothing is selected, the invoice addresses and directory rows stay as candidates, and a person
  -- confirms the recipient later.
  IF v_invoice_contact IN ('ambiguous', 'unsupported') THEN
    RETURN jsonb_build_object(
      'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
      'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails), 'needs_confirmation', true,
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  IF v_destinations = 1 THEN
    SELECT c INTO v_pick FROM jsonb_array_elements(v_all) c ORDER BY c->>'verified_at' DESC, c->>'id' LIMIT 1;
    RETURN jsonb_build_object(
      'channel', v_pick->>'channel', 'recipient_email', v_pick->>'email', 'portal_url', v_pick->>'portal_url',
      'source', 'directory', 'contact_id', v_pick->>'id', 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
    );
  END IF;

  IF v_destinations > 1 THEN
    v_notes := array_append(v_notes, 'conflicting');
  ELSIF v_limited = 0 THEN
    v_notes := array_append(v_notes, 'no_contact');
  END IF;
  RETURN jsonb_build_object(
    'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
    'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
    'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails),
      'candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Draft status and the template in use.
-- ---------------------------------------------------------------------------

-- The two-argument form is removed so that no caller can read a status without naming its template.
DROP FUNCTION dispute_draft_status(uuid, uuid);

-- Read live on every call. p_template_version is the template the calling app would write with now (D1b keeps
-- it as one constant beside the templates). A stored version counts as current only when its basis AND its
-- template match. Deploying a corrected template therefore makes every older draft stale at the first read,
-- with no wait for regeneration, and an old draft can never be shown as current by the new app.
CREATE FUNCTION dispute_draft_status(p_customer uuid, p_invoice uuid, p_template_version text) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_basis jsonb;
  v_latest "DisputeDraftVersion"%ROWTYPE;
  v_event "DisputeDraftEvent"%ROWTYPE;
  v_sha text;
BEGIN
  IF p_template_version IS NULL OR p_template_version !~ '^[a-z0-9-]{1,60}$' THEN
    RAISE EXCEPTION 'The draft status needs the template version in use.';
  END IF;
  v_basis := dispute_draft_basis(p_customer, p_invoice);
  SELECT v.* INTO v_latest
  FROM "DisputeDraftVersion" v
  JOIN "DisputeCommunication" c ON c.id = v.communication_id
  WHERE v.customer_id = p_customer AND v.invoice_id = p_invoice AND c.purpose = 'initial_dispute'
    AND v.author_type = 'tidemark'
  ORDER BY v.version_number DESC
  LIMIT 1;
  SELECT * INTO v_event FROM "DisputeDraftEvent"
  WHERE customer_id = p_customer AND invoice_id = p_invoice
  ORDER BY at DESC, id DESC
  LIMIT 1;

  -- The latest checks are not usable yet (not published, failed, or older than the latest review change for this
  -- customer). A stored version waits as stale until the next publish; nothing is shown as current meanwhile.
  IF (v_basis->>'eligible') IS DISTINCT FROM 'true' AND v_latest.id IS NOT NULL
     AND v_basis->>'reason' IN ('no_checks', 'checks_failed', 'checks_not_money_v1', 'checks_stale', 'checks_not_published') THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', v_basis->>'reason', 'version_id', v_latest.id,
                              'excluded', COALESCE(v_basis->'excluded', '[]'::jsonb));
  END IF;
  IF (v_basis->>'eligible') IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('state', 'none', 'reason', v_basis->>'reason', 'version_id', v_latest.id,
                              'excluded', COALESCE(v_basis->'excluded', '[]'::jsonb));
  END IF;
  v_sha := v_basis->>'sha256';
  -- A version written by another template is never current, even on the same basis. The moment an app with a
  -- corrected template is deployed, its reads stop showing the old wording; regeneration follows.
  IF v_latest.id IS NOT NULL AND v_latest.basis_sha256 = v_sha AND v_latest.template_version IS DISTINCT FROM p_template_version THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', 'template_changed', 'version_id', v_latest.id,
                              'basis_sha256', v_sha, 'excluded', v_basis->'excluded');
  END IF;
  IF v_latest.id IS NOT NULL AND v_latest.basis_sha256 = v_sha THEN
    RETURN jsonb_build_object('state', 'available', 'reason', NULL, 'version_id', v_latest.id, 'basis_sha256', v_sha,
                              'excluded', v_basis->'excluded');
  END IF;
  IF v_event.id IS NOT NULL AND v_event.outcome = 'failed' AND v_event.basis_sha256 = v_sha THEN
    RETURN jsonb_build_object('state', 'failed', 'reason', v_event.reason_code, 'detail', v_event.detail,
                              'failed_at', v_event.at, 'version_id', v_latest.id, 'basis_sha256', v_sha,
                              'excluded', v_basis->'excluded');
  END IF;
  IF v_latest.id IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'stale', 'reason', 'inputs_changed', 'version_id', v_latest.id,
                              'basis_sha256', v_sha, 'excluded', v_basis->'excluded');
  END IF;
  RETURN jsonb_build_object('state', 'awaiting', 'reason', NULL, 'version_id', NULL, 'basis_sha256', v_sha,
                            'excluded', v_basis->'excluded');
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Money.
-- ---------------------------------------------------------------------------

-- Checks the caller's aggregate amounts against limits. It does not compute them. D1b computes the exact
-- original total and requested amount with dd-core counted() (money-v1), the same code the checks and the
-- portal use, and this function validates the result: never above the run's own figure for the invoice,
-- never above the valid printed total, and the requested amount never above the sum of the R3, R4 and R5
-- findings. money-v1 is not written a second time in SQL.
CREATE OR REPLACE FUNCTION dispute_money_check(p_basis jsonb, p_payload jsonb, p_findings jsonb) RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_currency text := p_basis->'invoice'->>'currency';
  v_state text := p_payload->>'original_total_state';
  v_amount_state text := p_payload->>'amount_state';
  v_reason text := p_payload->>'amount_reason';
  v_original numeric;
  v_requested numeric;
  v_run_figure numeric;
  v_total_text text;
  v_printed numeric;
  v_mixed boolean;
  v_manual boolean;
  v_counted boolean;
  v_counted_sum numeric;
  v_counted_unknown boolean;
BEGIN
  v_mixed := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'currency' IS DISTINCT FROM v_currency);
  v_manual := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' = 'manual');
  v_counted := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' IN ('R3', 'R4', 'R5'));
  IF p_payload->'original_total' IS NOT NULL AND jsonb_typeof(p_payload->'original_total') <> 'null' THEN
    IF (p_payload->>'original_total') !~ '^(0|[1-9][0-9]{0,9})\.[0-9]{2}$' THEN
      RAISE EXCEPTION 'An amount must be written with two decimals.';
    END IF;
    v_original := (p_payload->>'original_total')::numeric;
  END IF;
  IF p_payload->'requested_amount' IS NOT NULL AND jsonb_typeof(p_payload->'requested_amount') <> 'null' THEN
    IF (p_payload->>'requested_amount') !~ '^(0|[1-9][0-9]{0,9})\.[0-9]{2}$' THEN
      RAISE EXCEPTION 'An amount must be written with two decimals.';
    END IF;
    v_requested := (p_payload->>'requested_amount')::numeric;
  END IF;

  -- A total that leaves out findings is never complete.
  IF v_mixed AND v_state IS DISTINCT FROM 'not_calculable' THEN
    RAISE EXCEPTION 'Findings in another currency leave the total not calculable.';
  END IF;
  IF v_manual AND v_state = 'complete' THEN
    RAISE EXCEPTION 'A total that leaves out a manual finding is not complete.';
  END IF;
  IF NOT v_manual AND v_state = 'excludes_manual' THEN
    RAISE EXCEPTION 'There is no manual finding to leave out.';
  END IF;

  -- The ceilings: the run's own money-v1 figure for this invoice and the valid printed total.
  v_run_figure := CASE WHEN (p_basis->'run'->>'disputable') ~ '^[0-9]+\.[0-9]{2}$' THEN (p_basis->'run'->>'disputable')::numeric END;
  -- The printed total is read only from ElementValue.value, the canonical amount the review layer stores
  -- (parseMoney(...).toFixed(2), checked by element_value_clean on every review write). The printed text
  -- ("$1,175.00", "USD 1,175", "1175") is never parsed here: SQL has no second money parser. A present total
  -- with no canonical value gives no printed total, so no amount is established (money-v1: no valid printed
  -- total, no money). portal_overview reads the total the same way.
  SELECT e.value INTO v_total_text FROM "ElementValue" e
  WHERE e.customer_id = (p_basis->>'customer_id')::uuid
    AND e.invoice_id = (p_basis->'invoice'->>'id')::uuid AND e.element_key = 'total_due' AND e.state = 'present'
    AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$';
  IF v_total_text IS NOT NULL THEN
    v_printed := v_total_text::numeric;
  END IF;
  -- The most the R3, R4 and R5 findings could ever add up to. counted() can only return this or less
  -- (overlapping findings are counted once). R1, R2 and manual findings never add requested dollars.
  SELECT COALESCE(sum((f->>'amount')::numeric), 0), COALESCE(bool_or(f->>'amount' IS NULL), false)
  INTO v_counted_sum, v_counted_unknown
  FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' IN ('R3', 'R4', 'R5');
  IF v_original IS NOT NULL AND ((v_run_figure IS NOT NULL AND v_original > v_run_figure) OR (v_printed IS NOT NULL AND v_original > v_printed)) THEN
    RAISE EXCEPTION 'The total is above what the checks found for this invoice.';
  END IF;

  IF v_amount_state = 'established' THEN
    IF v_mixed OR v_manual OR NOT v_counted OR v_requested IS NULL OR v_printed IS NULL OR v_run_figure IS NULL THEN
      RAISE EXCEPTION 'The requested amount cannot be established for these findings.';
    END IF;
    IF v_requested > v_run_figure OR v_requested > v_printed THEN
      RAISE EXCEPTION 'The requested amount is above what the checks found for this invoice.';
    END IF;
    IF v_counted_unknown OR v_requested > v_counted_sum THEN
      RAISE EXCEPTION 'The requested amount is above the findings that carry an amount.';
    END IF;
  ELSIF v_amount_state = 'not_established' THEN
    IF v_requested IS NOT NULL THEN
      RAISE EXCEPTION 'An amount that is not established is left empty.';
    END IF;
    IF (v_mixed AND v_reason <> 'currency_mismatch')
       OR (NOT v_mixed AND v_manual AND v_reason <> 'manual_finding_not_combined')
       OR (NOT v_mixed AND NOT v_manual AND NOT v_counted AND v_reason <> 'whole_invoice_only')
       OR (NOT v_mixed AND NOT v_manual AND v_counted AND (v_reason IN ('printed_total_not_valid')) IS NOT TRUE) THEN
      RAISE EXCEPTION 'That reason does not match these findings.';
    END IF;
  ELSE
    RAISE EXCEPTION 'The amount state is not known.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Draft text.
-- ---------------------------------------------------------------------------

-- Brackets, braces and angle brackets are allowed: reviewed identifiers and later customer wording may hold
-- them. What is refused is an unresolved placeholder. D1b's templates use {{name}} and nothing else, so a
-- leftover is always {{ or }}; the other patterns catch common template leftovers. A subject is one line.
CREATE FUNCTION dispute_text_unresolved(p_text text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_text ~ '(\{\{|\}\}|\$\{|<%|%>|\[object )';
$$;

ALTER TABLE "DisputeDraftVersion" DROP CONSTRAINT "DisputeDraftVersion_text_check";
ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_text_check" CHECK (
  char_length(btrim(subject)) BETWEEN 1 AND 300
  AND position(E'\n' IN subject) = 0 AND position(E'\r' IN subject) = 0
  AND char_length(btrim(body)) BETWEEN 1 AND 20000
  AND dispute_text_unresolved(subject) IS FALSE AND dispute_text_unresolved(body) IS FALSE
);

-- ---------------------------------------------------------------------------
-- 5. Contacts are for ocean carriers and NVOCCs only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_carrier_dispute_contact(
  p_customer uuid,
  p_biller uuid,
  p_replaces uuid,
  p_channel text,
  p_email text,
  p_portal_url text,
  p_scope text,
  p_scope_note text,
  p_source_ref text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event uuid;
  v_id uuid;
  v_party text;
  v_kind text;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT party_id, kind INTO v_party, v_kind FROM "Biller" WHERE id = p_biller AND customer_id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That carrier was not found for this customer.';
  END IF;
  -- Drafts are written for ocean carrier and NVOCC invoices only, so only those take a contact. NULL fails closed.
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Dispute contacts are kept for ocean carriers and NVOCCs only.';
  END IF;
  IF p_replaces IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CarrierDisputeContact" c
    WHERE c.id = p_replaces AND c.customer_id = p_customer AND c.biller_id = p_biller AND c.retired = false
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
  ) THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_contact_recorded', jsonb_build_object(
    'biller_id', p_biller, 'party_id', v_party, 'replaces', p_replaces, 'channel', p_channel,
    'email', NULLIF(btrim(COALESCE(p_email, '')), ''), 'portal_url', NULLIF(btrim(COALESCE(p_portal_url, '')), ''),
    'scope', p_scope, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierDisputeContact" (
    customer_id, biller_id, channel, email, portal_url, scope, scope_note, source_ref,
    verified_by_sub, verified_by_name, supersedes_id, audit_event_id
  ) VALUES (
    p_customer, p_biller, p_channel, lower(NULLIF(btrim(COALESCE(p_email, '')), '')),
    NULLIF(btrim(COALESCE(p_portal_url, '')), ''), p_scope, NULLIF(btrim(COALESCE(p_scope_note, '')), ''),
    btrim(COALESCE(p_source_ref, '')), btrim(p_sub), btrim(p_name), p_replaces, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Grants. CREATE OR REPLACE keeps the grants of the replaced functions.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION dispute_invoice_emails(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_text_unresolved(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_draft_status(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dispute_invoice_emails(text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_text_unresolved(text) TO dd_app;
GRANT EXECUTE ON FUNCTION dispute_draft_status(uuid, uuid, text) TO dd_app;
