-- E7: carrier dispute contacts by charge type and office or desk.
--
-- A contact can be limited to one charge type (demurrage or detention) and to one office or desk (free text).
-- Every existing row becomes charge_type 'both' and office NULL (any office), and resolves exactly as before:
-- for a carrier whose current contacts carry no limit, dispute_contact_resolution returns the same JSON as
-- D1a, so stored drafts keep the same basis hash and stay current.
--
-- Only additions and in-place replacements: the old app keeps working on this schema. The 11-argument
-- record_carrier_dispute_contact stays and carries a replaced row's limits over, so it never drops them.

-- ---------------------------------------------------------------------------
-- 1. Columns. Added with constant defaults, so no row is rewritten and the immutability trigger never fires.
-- ---------------------------------------------------------------------------
ALTER TABLE "CarrierDisputeContact"
  ADD COLUMN "charge_type" TEXT NOT NULL DEFAULT 'both',
  ADD COLUMN "office" TEXT;

ALTER TABLE "CarrierDisputeContact" ADD CONSTRAINT "CarrierDisputeContact_charge_type_check"
  CHECK (charge_type IN ('demurrage', 'detention', 'both'));
ALTER TABLE "CarrierDisputeContact" ADD CONSTRAINT "CarrierDisputeContact_office_check"
  CHECK (office IS NULL OR (office = btrim(office) AND char_length(office) BETWEEN 2 AND 200));

-- ---------------------------------------------------------------------------
-- 2. Which contact a draft uses.
-- ---------------------------------------------------------------------------
-- Unchanged from D1a: a reviewed address printed on the invoice comes first, and an invoice that names more
-- than one address, an address that can't be read whole, or instructions with no address is never overridden
-- by the directory. Only after that does the directory decide, among current all-invoices contacts:
--
--   charge type  The invoice's charge types are the charge values of its active charge lines (retired = false,
--                this customer only), and they count as known only when there is at least one such line and
--                every one has a reviewed charge field (line_field_ready). A 'both' contact always fits. A
--                demurrage or detention contact fits only when the charge types are known and are exactly that
--                one type. On an invoice with both types, or with no known types, a charge-specific contact is
--                neither a match nor ruled out: it stays open.
--   office       No reviewed invoice data names a carrier office or desk, so a contact with an office is never
--                a match. When its charge type fits, it stays open.
--
-- The applicable contacts are those whose charge type fits and that have no office. The most specific ones
-- win (charge-specific over 'both'). The winners are picked only when they share one destination AND no open
-- contact has another destination. Otherwise nothing is picked: the candidates stay listed, needs_confirmation
-- is true, and routing.reason says why. Nothing is guessed.
--
-- The 'routing' key, the per-candidate 'charge_type' and 'office' keys and the routing notes appear only when
-- a current contact of this carrier carries a limit, so an unlimited carrier's output is byte-for-byte D1a's.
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
  v_instructions text;
  v_candidates jsonb := '[]'::jsonb;
  v_history jsonb := '[]'::jsonb;
  v_limited integer;
  v_notes text[] := ARRAY[]::text[];
  v_pick jsonb;
  v_element jsonb := NULL;
  v_link_out jsonb := NULL;
  -- Routing.
  v_routed boolean := false;
  v_charges text[] := ARRAY[]::text[];
  v_known boolean := false;
  v_single text;
  v_scored jsonb;
  v_rank integer;
  v_top jsonb := '[]'::jsonb;
  v_top_dests text[] := ARRAY[]::text[];
  v_open_office integer := 0;
  v_open_charge integer := 0;
  v_reason text;
  v_result jsonb;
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
        v_invoice_contact := 'unsupported';
        v_notes := array_append(v_notes, 'invoice_contact_unsupported');
      ELSIF cardinality(v_emails) = 1 THEN
        v_invoice_contact := 'one_email';
        v_invoice_email := v_emails[1];
      ELSIF cardinality(v_emails) > 1 THEN
        v_invoice_contact := 'ambiguous';
        v_notes := array_append(v_notes, 'invoice_contact_ambiguous');
      ELSIF dispute_phone_only(COALESCE(v_contact.value, v_contact.text, '')) THEN
        v_invoice_contact := 'phone_only';
        v_notes := array_append(v_notes, 'invoice_contact_phone_only');
      ELSIF btrim(COALESCE(v_contact.value, v_contact.text, '')) <> '' THEN
        v_invoice_contact := 'instructions';
        v_instructions := btrim(COALESCE(v_contact.value, v_contact.text, ''));
        v_notes := array_append(v_notes, 'invoice_contact_instructions');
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
    SELECT COALESCE(jsonb_agg(
             jsonb_build_object(
               'id', c.id, 'channel', c.channel, 'email', c.email, 'portal_url', c.portal_url,
               'scope', c.scope, 'scope_note', c.scope_note, 'source_ref', c.source_ref,
               'verified_at', c.verified_at, 'verified_by_name', c.verified_by_name
             ) || CASE WHEN c.charge_type <> 'both' OR c.office IS NOT NULL
                       THEN jsonb_build_object('charge_type', c.charge_type, 'office', c.office)
                       ELSE '{}'::jsonb END
           ORDER BY c.id), '[]'::jsonb),
           COALESCE(bool_or(c.charge_type <> 'both' OR c.office IS NOT NULL), false)
    INTO v_candidates, v_routed
    FROM "CarrierDisputeContact" c
    WHERE c.customer_id = p_customer AND c.biller_id = v_biller AND c.retired = false
      AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
  END IF;

  -- The invoice's charge types, from its active, reviewed charge lines only.
  SELECT COALESCE(array_agg(DISTINCT l.charge ORDER BY l.charge), ARRAY[]::text[]),
         COALESCE(count(*) > 0 AND bool_and(
           l.charge IN ('demurrage', 'detention')
           AND line_field_ready(l.field_verification->'charge', l.charge, l.charge_page,
                                i.extraction_record->>'extraction_id', i.page_count) IS TRUE
         ), false)
  INTO v_charges, v_known
  FROM "ChargeLine" l
  JOIN "Invoice" i ON i.id = l.invoice_id AND i.customer_id = l.customer_id
  WHERE l.invoice_id = p_invoice AND l.customer_id = p_customer AND l.retired = false;
  IF v_known AND cardinality(v_charges) = 1 THEN
    v_single := v_charges[1];
  END IF;

  -- Each all-invoices candidate, judged. fit: its charge type fits. specific: limited to one charge type.
  -- open: could apply but can't be settled from reviewed data.
  SELECT COALESCE(jsonb_agg(c || jsonb_build_object(
           '_dest', concat_ws('|', c->>'channel', lower(c->>'email'), c->>'portal_url'),
           '_rank', CASE WHEN COALESCE(c->>'charge_type', 'both') = 'both' THEN 0 ELSE 1 END,
           '_applies', (COALESCE(c->>'charge_type', 'both') = 'both' OR c->>'charge_type' = v_single)
                       AND c->>'office' IS NULL,
           '_open_office', (COALESCE(c->>'charge_type', 'both') = 'both' OR c->>'charge_type' = v_single)
                           AND c->>'office' IS NOT NULL,
           '_open_charge', COALESCE(c->>'charge_type', 'both') <> 'both' AND v_single IS NULL
         ) ORDER BY c->>'id'), '[]'::jsonb)
  INTO v_scored
  FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'all_invoices';

  SELECT max((c->>'_rank')::integer) INTO v_rank FROM jsonb_array_elements(v_scored) c WHERE (c->>'_applies')::boolean;
  SELECT COALESCE(jsonb_agg(c ORDER BY c->>'id'), '[]'::jsonb),
         COALESCE(array_agg(DISTINCT c->>'_dest'), ARRAY[]::text[])
  INTO v_top, v_top_dests
  FROM jsonb_array_elements(v_scored) c WHERE (c->>'_applies')::boolean AND (c->>'_rank')::integer = v_rank;
  -- An open contact matters only when it would send somewhere the winners don't.
  SELECT count(*) FILTER (WHERE (c->>'_open_office')::boolean),
         count(*) FILTER (WHERE (c->>'_open_charge')::boolean)
  INTO v_open_office, v_open_charge
  FROM jsonb_array_elements(v_scored) c
  WHERE ((c->>'_open_office')::boolean OR (c->>'_open_charge')::boolean)
    AND NOT (c->>'_dest' = ANY (v_top_dests));

  SELECT count(*) INTO v_limited FROM jsonb_array_elements(v_candidates) c WHERE c->>'scope' = 'limited';
  IF v_limited > 0 THEN
    v_notes := array_append(v_notes, 'limited_scope_candidates');
  END IF;

  IF v_invoice_email IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_top) c
      WHERE NOT (c->>'channel' = 'email' AND lower(c->>'email') = v_invoice_email)
    ) THEN
      v_notes := array_append(v_notes, 'directory_differs');
    END IF;
    v_reason := 'invoice_contact';
    v_result := jsonb_build_object(
      'channel', 'email', 'recipient_email', v_invoice_email, 'portal_url', NULL,
      'source', 'invoice', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails)
    );
  ELSIF v_invoice_contact IN ('ambiguous', 'unsupported', 'instructions') THEN
    -- The directory must not decide for the invoice.
    v_reason := 'invoice_contact';
    v_result := jsonb_build_object(
      'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
      'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails), 'needs_confirmation', true,
      'invoice_instructions', v_instructions
    );
  ELSIF cardinality(v_top_dests) = 1 AND v_open_office = 0 AND v_open_charge = 0 THEN
    SELECT c INTO v_pick FROM jsonb_array_elements(v_top) c ORDER BY c->>'verified_at' DESC, c->>'id' LIMIT 1;
    v_reason := CASE WHEN v_rank = 1 THEN 'charge_type_match' ELSE 'general_contact' END;
    v_result := jsonb_build_object(
      'channel', v_pick->>'channel', 'recipient_email', v_pick->>'email', 'portal_url', v_pick->>'portal_url',
      'source', 'directory', 'contact_id', v_pick->>'id', 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails)
    );
  ELSE
    IF cardinality(v_top_dests) > 1 THEN
      v_notes := array_append(v_notes, 'conflicting');
      v_reason := 'tie';
    ELSIF v_open_office > 0 THEN
      v_reason := 'office_unresolved';
    ELSIF v_open_charge > 0 THEN
      v_reason := CASE WHEN v_known THEN 'charge_types_mixed' ELSE 'charge_types_unknown' END;
    ELSE
      v_reason := 'no_match';
      IF v_limited = 0 AND NOT v_routed THEN
        v_notes := array_append(v_notes, 'no_contact');
      END IF;
    END IF;
    IF v_routed THEN
      v_notes := array_append(v_notes, 'routing_' || v_reason);
    END IF;
    v_result := jsonb_build_object(
      'channel', 'unknown', 'recipient_email', NULL, 'portal_url', NULL,
      'source', 'none', 'contact_id', NULL, 'invoice_element', v_element, 'instructions_link', v_link_out,
      'invoice_contact', v_invoice_contact, 'invoice_emails', to_jsonb(v_emails)
    );
    IF v_routed AND v_reason <> 'no_match' THEN
      v_result := v_result || jsonb_build_object('needs_confirmation', true);
    END IF;
  END IF;

  v_result := v_result || jsonb_build_object('candidates', v_candidates, 'history_ids', v_history, 'notes', to_jsonb(v_notes));
  IF v_routed THEN
    v_result := v_result || jsonb_build_object('routing', jsonb_build_object(
      'policy', 'contact-routing-v1',
      'reason', v_reason,
      'charge_types', to_jsonb(v_charges),
      'charge_types_known', v_known
    ));
  END IF;
  RETURN v_result;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Writers. The new overload takes the limits; the 11-argument one stays for the old app.
-- ---------------------------------------------------------------------------
CREATE FUNCTION record_carrier_dispute_contact(
  p_customer uuid,
  p_biller uuid,
  p_replaces uuid,
  p_channel text,
  p_email text,
  p_portal_url text,
  p_scope text,
  p_scope_note text,
  p_source_ref text,
  p_charge_type text,
  p_office text,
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
  v_office text := NULLIF(btrim(COALESCE(p_office, '')), '');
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
  IF (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Dispute contacts are kept for ocean carriers and NVOCCs only.';
  END IF;
  IF (p_charge_type IN ('demurrage', 'detention', 'both')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Choose demurrage, detention or both.';
  END IF;
  IF v_office IS NOT NULL AND (char_length(v_office) BETWEEN 2 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'Keep the office or desk between 2 and 200 characters.';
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
    'scope', p_scope, 'charge_type', p_charge_type, 'office', v_office, 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierDisputeContact" (
    customer_id, biller_id, channel, email, portal_url, scope, scope_note, source_ref, charge_type, office,
    verified_by_sub, verified_by_name, supersedes_id, audit_event_id
  ) VALUES (
    p_customer, p_biller, p_channel, lower(NULLIF(btrim(COALESCE(p_email, '')), '')),
    NULLIF(btrim(COALESCE(p_portal_url, '')), ''), p_scope, NULLIF(btrim(COALESCE(p_scope_note, '')), ''),
    btrim(COALESCE(p_source_ref, '')), p_charge_type, v_office, btrim(p_sub), btrim(p_name), p_replaces, v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- The D1a signature, for the old app between migrate and merge. A new contact gets no limits. A replacement
-- keeps the limits of the row it replaces, so the old form can never silently widen a limited contact.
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
  v_charge_type text := 'both';
  v_office text;
BEGIN
  IF p_replaces IS NOT NULL THEN
    SELECT c.charge_type, c.office INTO v_charge_type, v_office
    FROM "CarrierDisputeContact" c
    WHERE c.id = p_replaces AND c.customer_id = p_customer AND c.biller_id = p_biller;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This changed since you opened it. Reload.';
    END IF;
  END IF;
  RETURN record_carrier_dispute_contact(
    p_customer, p_biller, p_replaces, p_channel, p_email, p_portal_url, p_scope, p_scope_note, p_source_ref,
    v_charge_type, v_office, p_sub, p_name
  );
END;
$$;

-- Retire a current contact. The retire row keeps every retired value, the limits included, and the reason.
CREATE OR REPLACE FUNCTION retire_carrier_dispute_contact(
  p_customer uuid,
  p_contact uuid,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row "CarrierDisputeContact"%ROWTYPE;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT * INTO v_row FROM "CarrierDisputeContact" c
  WHERE c.id = p_contact AND c.customer_id = p_customer AND c.retired = false
    AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_contact_retired', jsonb_build_object(
    'contact_id', p_contact, 'biller_id', v_row.biller_id, 'charge_type', v_row.charge_type, 'office', v_row.office,
    'reason', btrim(COALESCE(p_reason, '')), 'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "CarrierDisputeContact" (
    customer_id, biller_id, channel, email, portal_url, scope, scope_note, source_ref, charge_type, office,
    verified_by_sub, verified_by_name, supersedes_id, retired, retire_reason, audit_event_id
  ) VALUES (
    p_customer, v_row.biller_id, v_row.channel, v_row.email, v_row.portal_url, v_row.scope, v_row.scope_note,
    v_row.source_ref, v_row.charge_type, v_row.office, btrim(p_sub), btrim(p_name), v_row.id, true,
    btrim(COALESCE(p_reason, '')), v_event
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION record_carrier_dispute_contact(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_carrier_dispute_contact(uuid, uuid, uuid, text, text, text, text, text, text, text, text, text, text) TO dd_app;
