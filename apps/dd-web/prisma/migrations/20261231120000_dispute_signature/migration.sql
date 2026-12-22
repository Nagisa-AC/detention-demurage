-- Dispute email signature (dispute-email-v3) and the billed-party check when a package is prepared.
--
-- 1. A package made from now on ends with a signature between the draft's "Thank you," and the reference footer:
--    signer, firm, address, "On behalf of <legal name>". The values come from the newest firm profile and the
--    package's legal name, and are frozen in the package's choices, so they are part of the material the customer
--    approves (dispute-material-v2). Packages made before keep their material and hash exactly as they were.
-- 2. prepare_dispute_package refuses a placeholder address in the firm profile, a reply-to that is not the address
--    dispute emails are sent from, and an invoice billed to a name that is not the customer's legal name or an
--    alias. The send gate's own billed-party check is unchanged.
-- 3. When a draft is stored with a newer template, the customer's open packages with an older one lapse
--    (template_changed): the gate would never send them.
--
-- Rollout (owner), while no send is uncertain: apply this migration, merge, then `pnpm disputes reconcile`. No
-- worker or Terraform change. Between migrate and merge the old app cannot prepare a package (it is told to
-- reload); it can still send one already approved.

-- ---------------------------------------------------------------------------
-- 1. The lapse reason.
-- ---------------------------------------------------------------------------
ALTER TABLE "DisputePackageLapse" DROP CONSTRAINT "DisputePackageLapse_reason_check";
ALTER TABLE "DisputePackageLapse" ADD CONSTRAINT "DisputePackageLapse_reason_check" CHECK (reason IN (
  'material_changed', 'draft_withdrawn', 'finding_changed', 'authorization_changed', 'recipient_changed', 'legal_name_changed', 'approver_removed', 'template_changed'
));

-- ---------------------------------------------------------------------------
-- 2. The signature and what can stop a package. A problem function returns the sentence to show, or null.
-- ---------------------------------------------------------------------------
CREATE FUNCTION dispute_one_line(p_value text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT btrim(regexp_replace(COALESCE(p_value, ''), '\s+', ' ', 'g'))
$$;

-- The words are the v3 template's "signature" (packages/dd-core/src/disputes/templates.ts). A test compares them.
CREATE FUNCTION dispute_signature_text(p_signature jsonb) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT (p_signature->>'signer_name') || E'\n' || (p_signature->>'firm_name') || E'\n' || (p_signature->>'address')
    || E'\n' || 'On behalf of ' || (p_signature->>'legal_name')
$$;

-- True when the text holds an email address at a reserved placeholder name. The same rule as the report's
-- (dd-core placeholderAddressesIn); a test compares them.
CREATE FUNCTION dispute_placeholder_address(p_text text) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM regexp_matches(COALESCE(p_text, ''), '[^\s@<>()"'',;:]+@([A-Za-z0-9.-]+)', 'g') m
    WHERE regexp_replace(lower(m[1]), '\.$', '') ~ '(^|\.)(example|test|invalid|localhost|example\.(com|net|org))$'
  )
$$;

-- p_from: DISPUTE_FROM, the bare address this app sends dispute emails from. Null when it is not set.
CREATE FUNCTION dispute_sender_problem(p_firm "FirmProfileVersion", p_from text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN dispute_one_line(p_from) = '' THEN 'Carrier email is not set up, so a package cannot be prepared.'
    WHEN dispute_one_line(p_firm.signer_name) = '' OR dispute_one_line(p_firm.firm_name) = '' OR dispute_one_line(p_firm.reply_to) = ''
      THEN 'The firm profile has no signer, firm name or reply-to. Fill it in on the Firm page first.'
    WHEN dispute_placeholder_address(concat_ws(E'\n', p_firm.firm_name, p_firm.city_state, p_firm.reply_to, p_firm.signer_name, p_firm.signer_title))
      THEN 'The firm profile still has a placeholder address. Fix it on the Firm page first.'
    WHEN lower(dispute_one_line(p_firm.reply_to)) IS DISTINCT FROM lower(dispute_one_line(p_from))
      THEN format('The firm profile''s reply-to is %s, but dispute emails are sent from %s. Make them match on the Firm page first.',
                  left(dispute_one_line(p_firm.reply_to), 200), left(dispute_one_line(p_from), 200))
  END
$$;

-- The send gate's billed-party rule and sentence (dispute_common_checks), before the customer is asked to approve.
-- Null when no legal name is on file: preparing already refuses that with its own sentence.
CREATE FUNCTION dispute_billed_party_problem(p_customer uuid, p_invoice uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN (
      dispute_party_name_norm(i.billed_party) <> '' AND (
        dispute_party_name_norm(i.billed_party) = dispute_party_name_norm(l.legal_name)
        OR EXISTS (SELECT 1 FROM unnest(l.aliases) x WHERE dispute_party_name_norm(x) = dispute_party_name_norm(i.billed_party))
      )
    ) IS NOT TRUE
    THEN format('The invoice is billed to "%s", which is not the customer''s legal name or an alias on file.', left(i.billed_party, 200))
  END
  FROM "Invoice" i JOIN "CustomerLegalName" l ON l.id = customer_legal_name_id(p_customer)
  WHERE i.id = p_invoice AND i.customer_id = p_customer
$$;

-- What the staff Dispute email page shows before anyone presses Prepare, and what the app reads before it copies
-- any file. prepare_dispute_package checks both again under its locks. Writes nothing.
CREATE FUNCTION staff_dispute_prepare_problems(p_customer uuid, p_invoice uuid, p_from text) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'billed_party', dispute_billed_party_problem(p_customer, p_invoice),
    'sender', dispute_sender_problem((SELECT f FROM "FirmProfileVersion" f ORDER BY f.version DESC LIMIT 1), p_from)
  )
$$;

-- ---------------------------------------------------------------------------
-- 3. Material. As in D3a-2; with a signature in the choices, the policy is dispute-material-v2, the body holds the
--    signature before the footer, and the signature's own values are in the material too. Without one, the JSON is
--    byte for byte the v1 material, so every earlier package's hash still matches.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispute_version_material(p_version uuid, p_choices jsonb) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v "DisputeDraftVersion"%ROWTYPE;
  v_recipient text;
  v_findings jsonb;
  v_attachments jsonb;
  v_auth uuid;
  v_auth_sha text;
  v_related text[];
  v_signature jsonb := CASE WHEN jsonb_typeof(p_choices->'signature') = 'object' THEN p_choices->'signature' END;
BEGIN
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v.channel = 'email' THEN
    v_recipient := lower(v.recipient_email);
  ELSIF v.channel = 'unknown' AND dispute_selection_fits(
          v.contact, p_choices->'recipient'->>'kind', (p_choices->'recipient'->>'contact_id')::uuid,
          p_choices->'recipient'->>'email') THEN
    v_recipient := lower(p_choices->'recipient'->>'email');
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'finding_status_id', f.finding_status_id,
           'authorization_id', f.authorization_id,
           'claim', f.claim,
           'original_amount', f.original_amount
         ) ORDER BY f.finding_status_id), '[]'::jsonb)
  INTO v_findings
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;
  SELECT COALESCE(array_agg(x #>> '{}'), '{}') INTO v_related
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_choices->'related_document_ids') = 'array'
                                 THEN p_choices->'related_document_ids' ELSE '[]'::jsonb END) x;
  v_auth := NULLIF(v.basis->'representation'->>'authorization_id', '')::uuid;
  SELECT document_sha256 INTO v_auth_sha FROM "CustomerAuthorization" WHERE id = v_auth AND customer_id = v.customer_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('role', a.role, 'sha256', a.sha) ORDER BY a.role COLLATE "C", a.sha COLLATE "C"), '[]'::jsonb)
  INTO v_attachments
  FROM (
    SELECT d.role, d.document_sha256::text AS sha FROM "DisputeDraftAttachment" d
    WHERE d.version_id = v.id AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    UNION ALL
    SELECT 'authorization', v_auth_sha WHERE v_auth_sha IS NOT NULL
  ) a;
  RETURN jsonb_build_object(
    'policy', CASE WHEN v_signature IS NULL THEN 'dispute-material-v1' ELSE 'dispute-material-v2' END,
    'reference', p_choices->>'reference',
    'subject', v.subject,
    'body', v.body || CASE WHEN v_signature IS NULL THEN '' ELSE E'\n' || dispute_signature_text(v_signature) END || E'\n\n' || 'Tidemark ref: ' || (p_choices->>'reference'),
    'channel', CASE WHEN v_recipient IS NULL THEN v.channel ELSE 'email' END,
    'recipient_email', v_recipient,
    'findings', v_findings,
    'requested_amount', v.requested_amount,
    'requested_currency', v.requested_currency,
    'amount_state', v.amount_state,
    'amount_reason', v.amount_reason,
    'attachments', v_attachments,
    'legal_name_id', v.basis->'representation'->'legal_name_id',
    'authorization_id', v.basis->'representation'->'authorization_id',
    'deadline', p_choices->'deadline'
  ) || CASE WHEN v_signature IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('signature', v_signature) END;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Lapses. As in D3a-3, plus the template rule, for every invoice of the customer: the gate compares a package's
--    template with the newest any draft of the customer used. store_dispute_draft_version, preparing, approving
--    and sending all lock the customer first, so none of them runs beside this.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dispute_lapse_on_draft_event() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_template text;
BEGIN
  IF NEW.communication_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.outcome = 'withdrawn' THEN
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p WHERE p.communication_id = NEW.communication_id
    ), 'draft_withdrawn', NEW.reason_code);
  ELSIF NEW.outcome = 'created' THEN
    SELECT template_version INTO v_template FROM "DisputeDraftVersion" WHERE id = NEW.version_id;
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      WHERE p.customer_id = NEW.customer_id
        AND dispute_template_number(p.template_version) < dispute_template_number(v_template)
    ), 'template_changed', v_template);
    PERFORM lapse_dispute_packages(ARRAY(
      SELECT p.id FROM "DisputePackage" p
      WHERE p.communication_id = NEW.communication_id AND p.draft_version_id <> NEW.version_id
        AND dispute_package_open(p.id)
        AND dispute_package_material_matches(p.id, NEW.version_id) IS NOT TRUE
    ), 'material_changed', NULL);
  END IF;
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Preparing. As in D3a-2, plus p_from, the earlier-release refusal, the two problems and the signature. The
--    old 11-argument call still resolves here (p_from has a default) and is refused by its template.
-- ---------------------------------------------------------------------------
DROP FUNCTION prepare_dispute_package(uuid, uuid, uuid, uuid, text, uuid[], jsonb, jsonb, text, text, text);
CREATE FUNCTION prepare_dispute_package(
  p_package uuid,
  p_customer uuid,
  p_invoice uuid,
  p_version uuid,
  p_template text,
  p_related uuid[],
  p_deadline jsonb,
  p_attachments jsonb,
  p_note text,
  p_sub text,
  p_name text,
  p_from text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_comm uuid;
  v "DisputeDraftVersion"%ROWTYPE;
  v_status jsonb;
  v_statuses uuid[];
  v_now timestamptz;
  v_ny_today date;
  v_invoice "Invoice"%ROWTYPE;
  v_legal uuid;
  v_auth uuid;
  v_auth_row "CustomerAuthorization"%ROWTYPE;
  v_recipient_state text;
  v_source text;
  v_contact uuid;
  v_selection "DisputeRecipientSelection"%ROWTYPE;
  v_recipient jsonb;
  v_kind text;
  v_last date;
  v_zone text;
  v_cutoff timestamptz;
  v_deadline_note text;
  v_note text;
  v_related text[];
  v_choices jsonb;
  v_material jsonb;
  v_sha text;
  v_reference text;
  v_latest_package uuid;
  v_event uuid;
  v_bad text;
  v_firm "FirmProfileVersion"%ROWTYPE;
  v_problem text;
  a jsonb;
  i integer := 0;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF p_package IS NULL THEN
    RAISE EXCEPTION 'The package needs an id.';
  END IF;
  -- An app from before dispute-email-v3 has no signature to approve and does not say what address it sends from.
  IF (dispute_template_number(p_template) >= 3) IS NOT TRUE THEN
    RAISE EXCEPTION 'This page is from an earlier release. Reload after the deploy.';
  END IF;
  SELECT COALESCE(array_agg(finding_status_id ORDER BY finding_status_id), '{}') INTO v_statuses
  FROM "DisputeDraftFinding" WHERE version_id = p_version AND customer_id = p_customer;
  v_comm := dispute_package_locks(p_customer, p_invoice, v_statuses);
  v_now := clock_timestamp();
  v_ny_today := (v_now AT TIME ZONE 'America/New_York')::date;
  IF customer_may_dispute(p_customer) IS NOT TRUE THEN
    RAISE EXCEPTION 'This customer cannot dispute yet.';
  END IF;
  SELECT * INTO v FROM "DisputeDraftVersion" WHERE id = p_version AND customer_id = p_customer AND invoice_id = p_invoice;
  IF NOT FOUND OR v.communication_id IS DISTINCT FROM v_comm THEN
    RAISE EXCEPTION 'That draft was not found.';
  END IF;
  v_status := dispute_draft_status(p_customer, p_invoice, p_template);
  IF (v_status->>'state') IS DISTINCT FROM 'available' OR (v_status->>'version_id')::uuid IS DISTINCT FROM v.id
     OR v.template_version IS DISTINCT FROM p_template THEN
    RAISE EXCEPTION 'This draft is not current. Wait for it to be written again.';
  END IF;

  -- Every finding approved by staff with a current authorization, and the draft names that authorization.
  SELECT string_agg(f.finding_status_id::text, ', ') INTO v_bad
  FROM "DisputeDraftFinding" f
  JOIN "FindingStatus" s ON s.id = f.finding_status_id
  WHERE f.version_id = v.id AND (
    s.status IS DISTINCT FROM 'approved' OR f.status_at_generation IS DISTINCT FROM 'approved'
    OR f.authorization_id IS DISTINCT FROM current_authorization_id(f.finding_status_id)
    OR authorization_state(p_customer, f.finding_status_id, v.convention) IS DISTINCT FROM 'current'
  );
  IF v_bad IS NOT NULL OR cardinality(v_statuses) = 0 THEN
    RAISE EXCEPTION 'Every finding in the email must be approved by the customer first.';
  END IF;

  -- The verified legal name and the current authorization, both the ones the draft was written with.
  v_legal := customer_legal_name_id(p_customer);
  v_auth := customer_authorization_id(p_customer);
  IF v_legal IS NULL OR v.facts->'legal_name' IS NULL OR jsonb_typeof(v.facts->'legal_name') <> 'object'
     OR (v.facts->'legal_name'->>'id')::uuid IS DISTINCT FROM v_legal
     OR (v.basis->'representation'->>'legal_name_id')::uuid IS DISTINCT FROM v_legal THEN
    RAISE EXCEPTION 'Record the customer''s verified legal name, then wait for the draft to be written again.';
  END IF;
  IF v_auth IS NULL OR (customer_authorization_state(p_customer, v_now)->>'state') IS DISTINCT FROM 'current'
     OR (v.basis->'representation'->>'authorization_id')::uuid IS DISTINCT FROM v_auth THEN
    RAISE EXCEPTION 'The customer''s authorization is not current.';
  END IF;
  SELECT * INTO v_auth_row FROM "CustomerAuthorization" WHERE id = v_auth;
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice;

  -- The invoice is billed to the verified legal name or an alias, as the send gate also requires.
  v_problem := dispute_billed_party_problem(p_customer, p_invoice);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- The signature: the newest firm profile, read once here and frozen in the choices.
  SELECT * INTO v_firm FROM "FirmProfileVersion" ORDER BY version DESC LIMIT 1;
  v_problem := dispute_sender_problem(v_firm, p_from);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION '%', v_problem;
  END IF;

  -- Recipient (3.4).
  v_recipient_state := dispute_recipient_state(v.contact);
  IF v_recipient_state = 'set' AND v.channel = 'carrier_portal' THEN
    RAISE EXCEPTION 'This carrier takes disputes through its portal. Tidemark sends by email only for now.';
  ELSIF v_recipient_state = 'set' AND v.channel = 'email' THEN
    v_source := CASE WHEN v.contact->>'source' = 'directory' THEN 'directory' ELSE 'invoice' END;
    v_contact := CASE WHEN v_source = 'directory' THEN (v.contact->>'contact_id')::uuid END;
    IF v_source = 'directory' AND v_contact IS NULL THEN
      RAISE EXCEPTION 'The draft''s recipient has no contact on file.';
    END IF;
    v_recipient := jsonb_build_object('source', v_source, 'kind', NULL, 'contact_id', v_contact, 'email', lower(v.recipient_email));
  ELSIF v_recipient_state = 'confirm' THEN
    SELECT s.* INTO v_selection FROM "DisputeRecipientSelection" s
    WHERE s.communication_id = v_comm AND s.draft_version_id = v.id
      AND NOT EXISTS (SELECT 1 FROM "DisputeRecipientSelection" n WHERE n.supersedes_id = s.id);
    IF v_selection.id IS NULL THEN
      RAISE EXCEPTION 'Choose the recipient first.';
    END IF;
    IF v_selection.contact_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "CarrierDisputeContact" c WHERE c.id = v_selection.contact_id AND NOT c.retired
        AND NOT EXISTS (SELECT 1 FROM "CarrierDisputeContact" n WHERE n.supersedes_id = c.id)
    ) THEN
      RAISE EXCEPTION 'The chosen contact changed. Choose the recipient again.';
    END IF;
    v_source := 'selection';
    v_recipient := jsonb_build_object('source', 'selection', 'kind', v_selection.kind, 'contact_id', v_selection.contact_id,
                                      'email', v_selection.email);
  ELSE
    RAISE EXCEPTION 'No dispute contact on file fits this invoice. Add and verify one first.';
  END IF;

  -- Deadline decision (3.6). The cutoff is computed here; staff never type it. Late disputes are blocked.
  v_kind := p_deadline->>'kind';
  v_deadline_note := dispute_staff_text(p_deadline->>'note', CASE WHEN v_kind = 'printed_open' THEN 0 ELSE 3 END, 1000,
    'Say which sources you checked and what you followed, 3 to 1,000 characters.');
  IF v_kind = 'missed' THEN
    RAISE EXCEPTION 'The dispute window has passed. Late disputes are not sent.';
  ELSIF v_kind IN ('printed_open', 'conflicting_resolved') THEN
    BEGIN
      v_last := (p_deadline->>'last_day')::date;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Enter the last day to dispute as a date.';
    END;
    IF v_last IS NULL OR v_last > v_ny_today + 730 OR (v_invoice.invoice_date IS NOT NULL AND v_last < v_invoice.invoice_date) THEN
      RAISE EXCEPTION 'The last day must be on or after the invoice date and within two years.';
    END IF;
    v_zone := NULLIF(btrim(COALESCE(p_deadline->>'time_zone', '')), '');
    IF v_zone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_zone AND name ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)+$') THEN
      RAISE EXCEPTION 'Enter the time zone the carrier states, such as America/Los_Angeles, or leave it empty.';
    END IF;
    -- End of the last day where the carrier says; with no zone, the start of the last day in New York, which is
    -- before the end of that day anywhere.
    v_cutoff := CASE WHEN v_zone IS NOT NULL THEN ((v_last + 1)::timestamp AT TIME ZONE v_zone)
                     ELSE (v_last::timestamp AT TIME ZONE 'America/New_York') END;
    IF v_now >= v_cutoff THEN
      RAISE EXCEPTION 'The dispute window has passed. Late disputes are not sent.';
    END IF;
  ELSIF v_kind = 'no_deadline_found' THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'Choose what the deadline is.';
  END IF;

  -- One open package per communication. After a decline, a new one needs a staff note.
  IF EXISTS (
    SELECT 1 FROM "DisputePackage" p WHERE p.communication_id = v_comm
      AND (dispute_package_state(p.id, v_now)->>'state') IN ('awaiting_approval', 'approved', 'on_hold')
  ) THEN
    RAISE EXCEPTION 'This invoice already has a package open. Withdraw it or wait for it to end.';
  END IF;
  v_note := dispute_staff_text(p_note, 0, 1000, 'Keep the note to 3 to 1,000 characters.');
  IF v_note IS NOT NULL AND char_length(v_note) < 3 THEN
    RAISE EXCEPTION 'Keep the note to 3 to 1,000 characters.';
  END IF;
  SELECT p.id INTO v_latest_package FROM "DisputePackage" p WHERE p.communication_id = v_comm
  ORDER BY p.prepared_at DESC, p.id DESC LIMIT 1;
  IF v_latest_package IS NOT NULL AND EXISTS (SELECT 1 FROM "DisputePackageDecline" d WHERE d.package_id = v_latest_package)
     AND v_note IS NULL THEN
    RAISE EXCEPTION 'The customer declined the last package. Add a note saying why a new one is right.';
  END IF;

  -- Related invoices: only ones the draft lists (never suggested by default).
  SELECT COALESCE(array_agg(DISTINCT x::text ORDER BY x::text), '{}') INTO v_related FROM unnest(COALESCE(p_related, '{}')) x;
  IF EXISTS (
    SELECT 1 FROM unnest(v_related) r
    WHERE NOT EXISTS (SELECT 1 FROM "DisputeDraftAttachment" d WHERE d.version_id = v.id AND d.role = 'related_invoice' AND d.document_id::text = r)
  ) THEN
    RAISE EXCEPTION 'That related invoice is not in this draft.';
  END IF;

  v_reference := dispute_package_reference(p_package);
  v_choices := jsonb_build_object(
    'reference', v_reference,
    'recipient', v_recipient,
    'related_document_ids', to_jsonb(v_related),
    'deadline', jsonb_build_object('kind', v_kind, 'last_day', v_last, 'time_zone', v_zone, 'cutoff_at', v_cutoff,
                                   'note', v_deadline_note),
    'signature', jsonb_build_object(
      'firm_profile_id', v_firm.id,
      'signer_name', dispute_one_line(v_firm.signer_name),
      'firm_name', dispute_one_line(v_firm.firm_name),
      'address', dispute_one_line(v_firm.reply_to),
      'legal_name', dispute_one_line(customer_legal_name_text(p_customer, v_legal))
    )
  );
  v_material := dispute_version_material(v.id, v_choices);
  IF v_material->>'recipient_email' IS NULL OR v_material->>'channel' IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'The chosen recipient does not fit this draft. Choose the recipient again.';
  END IF;
  v_sha := dispute_material_sha(v_material);

  -- The copies must be exactly the material's attachments, one row each, the authorization included.
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The package needs its attachments.';
  END IF;
  IF (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('role', x->>'role', 'sha256', x->>'source_sha256')
                    ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C"), '[]'::jsonb)
    FROM jsonb_array_elements(p_attachments) x
  ) IS DISTINCT FROM v_material->'attachments' THEN
    RAISE EXCEPTION 'The attachments do not match the draft. Reload and try again.';
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'dispute_package_prepared', jsonb_build_object(
    'package_id', p_package, 'invoice_id', p_invoice, 'draft_version_id', v.id, 'reference', v_reference,
    'material_sha256', v_sha, 'recipient', v_recipient, 'deadline', v_choices->'deadline', 'note', v_note,
    'staff_sub', btrim(p_sub)
  ))
  RETURNING id INTO v_event;
  INSERT INTO "DisputePackage" (
    id, customer_id, invoice_id, communication_id, draft_version_id, template_version, kind, root_package_id, reference,
    subject, body, channel, recipient_email, recipient_source, recipient_contact_id, recipient_selection_id,
    requested_amount, requested_currency, amount_state, amount_reason,
    legal_name_id, legal_name_text, billed_party_text, authorization_id,
    deadline_kind, deadline_last_day, deadline_time_zone, deadline_cutoff_at, deadline_note,
    choices, material, material_sha256, staff_note, prepared_by_sub, prepared_by_name, audit_event_id
  ) VALUES (
    p_package, p_customer, p_invoice, v_comm, v.id, v.template_version, 'initial', p_package, v_reference,
    v_material->>'subject', v_material->>'body', 'email', v_material->>'recipient_email', v_source,
    CASE WHEN v_source = 'directory' THEN v_contact END, v_selection.id,
    v.requested_amount, v.requested_currency, v.amount_state, v.amount_reason,
    v_legal, customer_legal_name_text(p_customer, v_legal), v_invoice.billed_party, v_auth,
    v_kind, v_last, v_zone, v_cutoff, v_deadline_note,
    v_choices, v_material, v_sha, v_note, btrim(p_sub), btrim(p_name), v_event
  );
  INSERT INTO "DisputePackageFinding" (package_id, customer_id, invoice_id, finding_status_id, authorization_id)
  SELECT p_package, p_customer, p_invoice, f.finding_status_id, f.authorization_id
  FROM "DisputeDraftFinding" f WHERE f.version_id = v.id;

  FOR a IN SELECT x FROM jsonb_array_elements(p_attachments) x ORDER BY x->>'role' COLLATE "C", x->>'source_sha256' COLLATE "C" LOOP
    i := i + 1;
    IF a->>'role' = 'authorization' THEN
      IF (a->>'authorization_id')::uuid IS DISTINCT FROM v_auth OR a->>'source_sha256' IS DISTINCT FROM v_auth_row.document_sha256
         OR (a->>'bytes')::integer IS DISTINCT FROM v_auth_row.document_bytes THEN
        RAISE EXCEPTION 'The authorization copy does not match the authorization on file.';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM "DisputeDraftAttachment" d
      WHERE d.version_id = v.id AND d.role = a->>'role' AND d.document_id = (a->>'source_document_id')::uuid
        AND d.document_sha256 = a->>'source_sha256'
        AND (d.role = 'invoice' OR d.document_id::text = ANY (v_related))
    ) THEN
      RAISE EXCEPTION 'That attachment is not in this draft.';
    END IF;
    IF a->>'copy_sha256' IS DISTINCT FROM a->>'source_sha256' THEN
      RAISE EXCEPTION 'A copied file does not match its source. Try again.';
    END IF;
    INSERT INTO "DisputePackageAttachment" (
      package_id, customer_id, position, role, source_document_id, authorization_id, source_sha256,
      copy_key, copy_version_id, copy_sha256, filename, bytes
    ) VALUES (
      p_package, p_customer, i, a->>'role',
      CASE WHEN a->>'role' <> 'authorization' THEN (a->>'source_document_id')::uuid END,
      CASE WHEN a->>'role' = 'authorization' THEN v_auth END,
      a->>'source_sha256', a->>'copy_key', a->>'copy_version_id', a->>'copy_sha256', a->>'filename', (a->>'bytes')::integer
    );
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM "DisputePackageAttachment" WHERE package_id = p_package AND role = 'authorization') THEN
    RAISE EXCEPTION 'The package needs the authorization attached.';
  END IF;
  RETURN jsonb_build_object('package_id', p_package, 'reference', v_reference, 'material_sha256', v_sha);
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Grants.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION dispute_one_line(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_signature_text(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_placeholder_address(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_sender_problem("FirmProfileVersion", text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_billed_party_problem(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION staff_dispute_prepare_problems(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION prepare_dispute_package(uuid, uuid, uuid, uuid, text, uuid[], jsonb, jsonb, text, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION staff_dispute_prepare_problems(uuid, uuid, text) TO dd_app;
GRANT EXECUTE ON FUNCTION prepare_dispute_package(uuid, uuid, uuid, uuid, text, uuid[], jsonb, jsonb, text, text, text, text) TO dd_app;
