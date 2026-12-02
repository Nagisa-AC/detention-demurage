-- H2c-3b. Lift the approval freeze. Rollout, by hand:
-- 1. Stop the worker.
-- 2. Close the staff app.
-- 3. Apply this migration.
-- 4. Merge, and wait for the web deploy.
-- 5. Deploy the worker.
-- 6. Reopen the staff app.
--
-- approve_invoice is replaced with the body from 20261204120000_approve_command,
-- minus its first statement, the pause RAISE. Nothing else changes.
-- CREATE OR REPLACE keeps the owner, the grants, and the comment.

CREATE OR REPLACE FUNCTION approve_invoice(
  p_customer uuid,
  p_invoice uuid,
  p_reviewer_sub text,
  p_reviewer_name text,
  p_expected bigint,
  p_party_id text,
  p_settings_version integer
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hash text;
  v_revision bigint;
  v_extraction text;
  v_version integer;
  v_config jsonb;
  v_chosen text;
  v_biller uuid;
  v_pages jsonb;
  v_event uuid;
  v_sub text;
  v_name text;
BEGIN
  PERFORM review_reviewer(p_reviewer_sub, p_reviewer_name);
  v_sub := btrim(p_reviewer_sub);
  v_name := btrim(p_reviewer_name);
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT d.sha256, i.review_revision, i.extraction_record->>'extraction_id'
    INTO v_hash, v_revision, v_extraction
  FROM "Invoice" i
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
  WHERE i.id = p_invoice AND i.customer_id = p_customer
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That invoice was not found.';
  END IF;
  IF p_expected IS NULL OR v_revision IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'This invoice changed. Reload it and try again.';
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT FALSE THEN
    RAISE EXCEPTION 'This invoice is already approved.';
  END IF;
  IF invoice_review_ready(p_invoice, v_sub) IS NOT TRUE THEN
    RAISE EXCEPTION 'This invoice is not ready for approval.';
  END IF;

  -- The carrier, checked under the customer lock against the current settings.
  SELECT version, config INTO v_version, v_config
  FROM "CustomerConfigVersion"
  WHERE customer_id = p_customer
  ORDER BY version DESC
  LIMIT 1;
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'No settings yet. Add them in customer settings.';
  END IF;
  IF p_party_id IS NULL OR btrim(p_party_id) = '' THEN
    RAISE EXCEPTION 'Choose a billing party before approving.';
  END IF;
  IF p_settings_version IS DISTINCT FROM v_version
     OR NOT (
       COALESCE(v_config->'billing_parties'->'pursue', '[]'::jsonb) ? p_party_id
       OR COALESCE(v_config->'billing_parties'->'do_not_pursue', '[]'::jsonb) ? p_party_id
     ) THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;
  SELECT id INTO v_biller FROM "Biller" WHERE customer_id = p_customer AND party_id = p_party_id;
  IF v_biller IS NULL THEN
    RAISE EXCEPTION 'That billing party is not in the current settings.';
  END IF;
  -- The carrier approved is the one chosen on this invoice, not a value only the form carries.
  SELECT payload->>'party_id' INTO v_chosen
  FROM "AuditEvent"
  WHERE customer_id = p_customer AND action = 'billing_party_set' AND payload->>'invoice_id' = p_invoice::text
  ORDER BY at DESC, id DESC
  LIMIT 1;
  IF v_chosen IS DISTINCT FROM p_party_id THEN
    RAISE EXCEPTION 'Choose a billing party before approving.';
  END IF;

  SELECT COALESCE(jsonb_agg(page ORDER BY page), '[]'::jsonb) INTO v_pages
  FROM "PageAcknowledgement"
  WHERE invoice_id = p_invoice AND reviewer_sub = v_sub AND extraction_id::text = v_extraction;

  -- The insert bumps eligibility once, through eligibility_revision_on_audit.
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (
    p_customer,
    v_name,
    'review_decision',
    jsonb_build_object(
      'document_hash', v_hash,
      'element_key', 'charge_lines',
      'extracted_text', NULL,
      'outcome', 'approved',
      'page', NULL,
      'decided_by', v_name,
      'decided_at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'review_policy', 'review-v1',
      'invoice_id', p_invoice::text,
      'party_id', p_party_id,
      'settings_version', v_version,
      'reviewer_sub', v_sub,
      'review_revision', v_revision,
      'extraction_id', v_extraction,
      'acknowledged_pages', v_pages
    )
  )
  RETURNING id INTO v_event;
  UPDATE "Invoice"
  SET approved_revision = v_revision,
      approved_by = v_sub,
      approved_at = clock_timestamp(),
      approved_event_id = v_event,
      biller_id = v_biller
  WHERE id = p_invoice AND customer_id = p_customer;
END;
$$;
