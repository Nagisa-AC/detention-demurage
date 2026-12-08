-- Portal Overview (P01): the reviewed inputs for overlap-safe totals, and H4 in the portal.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so the portal deploys. Wait for the deploy.
-- The worker and the staff app do not change.
-- In the window, the old portal build keeps working: portal_invoices gains one column (aside_reason) and
-- keeps every column it had, and the old build never calls portal_overview. The old build's Overview
-- shows "Recovered" from portal_money_totals, which now matches the ledger for every finding status
-- (see below). A new portal build that runs before this migration gets an error page, so apply first.
--
-- What changes:
-- * portal_overview(sub): one row per invoice the customer may see, with the reviewed inputs money-v1's
--   counted() needs for the findings in the Overview bars. The portal server runs counted() from
--   dd-core; nothing here adds findings up. Lines and the printed total are returned only for invoices
--   that have such a finding, and never reach the browser.
-- * Replaced originals (invoice_replaced) leave every portal list, detail, finding, and total.
-- * A set-aside invoice (invoice_set_aside_id) shows Not audited with the recorded reason, and has no
--   finding or amount in any total. Closes the TODO(H4) in 20261212140000_portal_money_statuses.
-- * portal_money_totals: qualifying ledger entries less reversals of those exact entries, per currency,
--   over every finding status of the customer's invoices that are neither replaced nor set aside.
-- * portal_invoice_rows (legacy list, same columns and grant) shows Not audited for a set-aside invoice.
-- * Issued reports (portal_report_rows) and audit records do not change.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dd_portal_reader') THEN
    RAISE EXCEPTION 'dd_portal_reader does not exist. Run prisma/create-portal-role.sql as the migration owner, then migrate.';
  END IF;
END
$$;

-- The H4 tables and read helpers the portal uses. Their conditions are H4's own; nothing here restates them.
GRANT SELECT ON TABLE "InvoiceReread", "InvoiceSetAside" TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION invoice_replaced(uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION invoice_set_aside_id(uuid) TO dd_portal_reader;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;

-- ---------------------------------------------------------------------------
-- Findings and invoices, with H4
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION portal_finding_view(p_customer uuid)
RETURNS TABLE (
  invoice_id uuid,
  finding_status_id uuid,
  label text,
  step integer,
  finding_id uuid,
  amount numeric,
  amount_note text,
  currency text,
  recovered jsonb
)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_status record;
  v_send record;
  v_auth record;
  v_run record;
  v_convention text;
  v_found uuid;
  v_net numeric;
  v_any boolean;
BEGIN
  SELECT p.id, p.page_records INTO v_run FROM portal_published_run(p_customer) p;
  IF v_run.id IS NOT NULL THEN
    v_convention := portal_chosen_convention(v_run.page_records);
  END IF;

  FOR v_status IN
    SELECT s.id, s.invoice_id, s.status, s.approved_convention, s.reply_submission_id, s.agreed_amount, s.agreed_currency
    FROM "FindingStatus" s
    WHERE s.customer_id = p_customer AND s.status <> 'identified'
      AND invoice_replaced(s.invoice_id) IS FALSE
      AND invoice_set_aside_id(s.invoice_id) IS NULL
    ORDER BY s.invoice_id, s.id
  LOOP
    invoice_id := v_status.invoice_id;
    finding_status_id := v_status.id;
    label := NULL;
    step := NULL;
    finding_id := NULL;
    amount := NULL;
    amount_note := NULL;
    currency := NULL;

    -- The latest send of this finding status, and the authorization it carried.
    SELECT fs.id, fs.authorization_id INTO v_send
    FROM "FindingSubmission" fs
    WHERE fs.customer_id = p_customer AND fs.finding_status_id = v_status.id
    ORDER BY fs.sent_at DESC, fs.id DESC
    LIMIT 1;

    IF v_status.status IN ('accepted', 'rejected', 'realized') THEN
      -- The send the carrier's reply answers.
      SELECT a.authorized_finding_id, a.authorized_amount, a.authorized_currency INTO v_auth
      FROM "FindingSubmission" fs
      JOIN "FindingAuthorization" a
        ON a.id = fs.authorization_id AND a.customer_id = fs.customer_id AND a.finding_status_id = fs.finding_status_id
      WHERE fs.id = v_status.reply_submission_id
        AND fs.customer_id = p_customer
        AND fs.finding_status_id = v_status.id;
      IF v_auth.authorized_finding_id IS NOT NULL THEN
        finding_id := v_auth.authorized_finding_id;
        IF v_status.status = 'rejected' THEN
          label := 'Carrier declined';
          step := 4;
          currency := v_auth.authorized_currency;
        ELSE
          label := 'Accepted';
          step := 5;
          amount := v_status.agreed_amount;
          currency := COALESCE(v_status.agreed_currency, v_auth.authorized_currency);
          IF amount IS NULL THEN
            amount_note := 'to_be_confirmed';
          END IF;
        END IF;
      END IF;
    ELSIF v_status.status IN ('disputed', 'dropped') AND v_send.id IS NOT NULL THEN
      -- The exact authorization that was sent, never a newer unsent one.
      SELECT a.authorized_finding_id, a.authorized_amount, a.authorized_currency INTO v_auth
      FROM "FindingAuthorization" a
      WHERE a.id = v_send.authorization_id AND a.customer_id = p_customer AND a.finding_status_id = v_status.id;
      IF v_auth.authorized_finding_id IS NOT NULL THEN
        finding_id := v_auth.authorized_finding_id;
        currency := v_auth.authorized_currency;
        IF v_status.status = 'disputed' THEN
          label := 'Under dispute';
          step := 3;
          amount := v_auth.authorized_amount;
          IF amount IS NULL THEN
            amount_note := 'to_be_confirmed';
          END IF;
        ELSE
          label := 'Closed';
          step := 0;
        END IF;
      END IF;
    ELSIF v_status.status = 'approved' THEN
      -- The current authorization, only when its own run is published and kept the finding.
      SELECT a.authorized_finding_id, a.authorized_amount, a.authorized_currency, a.authorized_run_id, a.authorized_convention
      INTO v_auth
      FROM "FindingAuthorization" a
      WHERE a.customer_id = p_customer AND a.finding_status_id = v_status.id
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 1;
      IF v_auth.authorized_finding_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM "Finding" f
           WHERE f.id = v_auth.authorized_finding_id
             AND f.customer_id = p_customer
             AND f.finding_status_id = v_status.id
             AND f.processing_run_id = v_auth.authorized_run_id
             AND f.convention = v_auth.authorized_convention
         )
         AND portal_finding_counts(p_customer, v_auth.authorized_finding_id) THEN
        finding_id := v_auth.authorized_finding_id;
        label := 'Approved';
        step := 2;
        currency := v_auth.authorized_currency;
        IF (authorization_state(p_customer, v_status.id, v_status.approved_convention) = 'current') IS NOT TRUE THEN
          amount_note := 'being_reviewed';
        ELSIF v_auth.authorized_amount IS NULL THEN
          amount_note := 'to_be_confirmed';
        ELSE
          amount := v_auth.authorized_amount;
        END IF;
      END IF;
    END IF;

    -- Validated, and an approval that cannot be shown yet: the eligible published run's own finding.
    -- portal_invoice_checked requires the run to be fresh, so stale checks show no unsent Validated amount.
    IF label IS NULL AND v_status.status IN ('validated', 'approved') AND v_run.id IS NOT NULL
       AND portal_invoice_checked(p_customer, v_status.invoice_id) THEN
      SELECT f.id INTO v_found
      FROM "Finding" f
      WHERE f.customer_id = p_customer
        AND f.processing_run_id = v_run.id
        AND f.finding_status_id = v_status.id
        AND f.convention = v_convention
        AND portal_finding_counts(p_customer, f.id)
      ORDER BY f.id
      LIMIT 1;
      IF v_found IS NOT NULL THEN
        SELECT f.id, f.disputable_amount, f.currency INTO finding_id, amount, currency
        FROM "Finding" f WHERE f.id = v_found;
        label := 'Validated';
        step := 1;
      END IF;
    END IF;

    IF label IS NULL THEN
      CONTINUE;
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object('currency', r.currency, 'amount', money_text(r.amount)) ORDER BY r.currency), '[]'::jsonb),
           bool_or(r.amount > 0)
      INTO recovered, v_any
    FROM portal_status_recovered(p_customer, v_status.id) r;

    -- Money came back. Full only when the agreed amount is known and the net in its currency reaches it.
    IF v_any IS TRUE AND label <> 'Closed' THEN
      SELECT r.amount INTO v_net
      FROM portal_status_recovered(p_customer, v_status.id) r
      WHERE r.currency = v_status.agreed_currency;
      IF v_status.agreed_amount IS NOT NULL AND v_net IS NOT NULL AND (v_net >= v_status.agreed_amount) IS TRUE THEN
        label := 'Recovered';
        step := 7;
      ELSE
        label := 'Partially recovered';
        step := 6;
      END IF;
    END IF;

    RETURN NEXT;
  END LOOP;
END
$fn$;

CREATE OR REPLACE FUNCTION portal_invoice_view(p_customer uuid)
RETURNS TABLE (
  invoice_id uuid,
  invoice_number text,
  currency text,
  stage text,
  status text,
  recovered jsonb
)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH run AS (
    SELECT p.id, p.page_records, portal_chosen_convention(p.page_records) AS convention
    FROM portal_published_run(p_customer) p
  ),
  findings AS (
    SELECT * FROM portal_finding_view(p_customer)
  ),
  money AS (
    SELECT f.invoice_id, r.currency, sum(r.amount) AS amount
    FROM findings f
    CROSS JOIN LATERAL portal_status_recovered(p_customer, f.finding_status_id) r
    GROUP BY f.invoice_id, r.currency
  ),
  rolled AS (
    SELECT f.invoice_id,
           count(*) AS shown,
           bool_or(f.label IN ('Recovered', 'Partially recovered')) AS any_money,
           bool_and(f.label IN ('Recovered', 'Closed', 'Carrier declined')) AS all_settled,
           bool_and(f.label = 'Closed') AS all_closed,
           (array_agg(f.label ORDER BY f.step DESC, f.finding_status_id))[1] AS furthest
    FROM findings f
    GROUP BY f.invoice_id
  ),
  marked AS (
    SELECT i.id,
           i.invoice_number,
           i.currency,
           portal_invoice_stage(p_customer, i.id) AS stage,
           portal_run_item(run.page_records, run.convention, i.id) AS item,
           run.id AS run_id,
           run.page_records,
           run.convention
    FROM "Invoice" i
    LEFT JOIN run ON true
    WHERE i.customer_id = p_customer
      AND invoice_replaced(i.id) IS FALSE
  )
  SELECT m.id,
         m.invoice_number::text,
         m.currency::text,
         m.stage,
         (CASE
           WHEN invoice_set_aside_id(m.id) IS NOT NULL THEN 'Not audited'
           WHEN rolled.shown > 0 AND rolled.any_money AND rolled.all_settled THEN 'Recovered'
           WHEN rolled.shown > 0 AND rolled.any_money THEN 'Partially recovered'
           WHEN rolled.shown > 0 AND rolled.all_closed THEN 'Closed'
           WHEN rolled.shown > 0 THEN rolled.furthest
           WHEN m.stage <> 'Checked' THEN m.stage
           WHEN (m.item->>'do_not_pursue' = 'true') IS TRUE THEN 'Not pursued'
           WHEN COALESCE(m.item->>'superseded_by', '') <> '' THEN 'Replaced'
           -- H4: a replaced original is never listed (above), and a set-aside invoice is Not audited.
           WHEN invoice_is_approved(p_customer, m.id) IS TRUE
             AND invoice_replaced(m.id) IS FALSE
             AND invoice_set_aside_id(m.id) IS NULL
             AND m.item IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM "Finding" f
               WHERE f.customer_id = p_customer AND f.invoice_id = m.id
                 AND f.processing_run_id = m.run_id AND f.convention = m.convention
             )
             AND NOT EXISTS (SELECT 1 FROM "FindingStatus" s WHERE s.customer_id = p_customer AND s.invoice_id = m.id)
             AND NOT EXISTS (
               SELECT 1
               FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(m.page_records->'needs_info'->m.convention) = 'array'
                      THEN m.page_records->'needs_info'->m.convention ELSE '[]'::jsonb END
                 || CASE WHEN jsonb_typeof(m.page_records->'not_evaluable'->m.convention) = 'array'
                      THEN m.page_records->'not_evaluable'->m.convention ELSE '[]'::jsonb END
               ) AS note
               WHERE note->>'invoice_db_id' = m.id::text
             )
             AND NOT EXISTS (
               SELECT 1 FROM "InvoiceReissue" l
               WHERE l.customer_id = p_customer
                 AND l.original_invoice_id = m.id
                 AND l.supersedes_id IS NULL
                 AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" u WHERE u.supersedes_id = l.id)
             )
             THEN 'No issues found'
           WHEN EXISTS (SELECT 1 FROM "FindingStatus" s WHERE s.customer_id = p_customer AND s.invoice_id = m.id AND s.status = 'identified')
             THEN 'Being checked'
           ELSE 'Checked'
         END)::text,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('currency', money.currency, 'amount', money_text(money.amount)) ORDER BY money.currency)
           FROM money
           WHERE money.invoice_id = m.id
         ), '[]'::jsonb)
  FROM marked m
  LEFT JOIN rolled ON rolled.invoice_id = m.id
  ORDER BY m.invoice_number, m.id;
END
$fn$;

-- portal_invoices gains aside_reason, so it is dropped and created again with the same owner and grant.
DROP FUNCTION portal_invoices(text, uuid);

CREATE FUNCTION portal_invoices(p_sub text, p_invoice uuid DEFAULT NULL)
RETURNS TABLE (
  invoice_id uuid,
  invoice_number text,
  received_on date,
  currency text,
  status text,
  recovered jsonb,
  approved boolean,
  invoice_date date,
  from_name text,
  from_kind text,
  container text,
  billed numeric,
  charged_from date,
  charged_to date,
  aside_reason text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_customer uuid;
BEGIN
  v_customer := portal_reader_customer(p_sub);
  RETURN QUERY
  WITH shown AS (
    SELECT v.*, invoice_is_approved(v_customer, v.invoice_id) IS TRUE AS ok
    FROM portal_invoice_view(v_customer) v
    WHERE p_invoice IS NULL OR v.invoice_id = p_invoice
  ),
  config AS (
    SELECT c.config FROM "CustomerConfigVersion" c
    WHERE c.customer_id = v_customer
    ORDER BY c.version DESC
    LIMIT 1
  )
  SELECT s.invoice_id,
         s.invoice_number,
         (d.received_at AT TIME ZONE 'America/New_York')::date,
         s.currency,
         s.status,
         s.recovered,
         s.ok,
         CASE WHEN s.ok THEN i.invoice_date END,
         -- The name in settings for the approved billing party, else the reviewed name printed on this
         -- invoice. Never a carrier a dispute was later sent to.
         CASE WHEN s.ok THEN COALESCE(
           NULLIF(btrim((SELECT config.config->'party_names'->>party.id FROM config)), ''),
           NULLIF(btrim(i.billing_party), '')
         ) END,
         CASE WHEN s.ok THEN (SELECT b.kind FROM "Biller" b WHERE b.customer_id = v_customer AND b.party_id = party.id) END,
         CASE WHEN s.ok THEN (
           SELECT e.value FROM "ElementValue" e
           WHERE e.customer_id = v_customer AND e.invoice_id = s.invoice_id AND e.element_key = 'container_number'
             AND e.state = 'present' AND e.value ~ '^[A-Z]{4}[0-9]{7}$'
         ) END,
         CASE WHEN s.ok THEN (
           SELECT e.value::numeric FROM "ElementValue" e
           WHERE e.customer_id = v_customer AND e.invoice_id = s.invoice_id AND e.element_key = 'total_due'
             AND e.state = 'present' AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$'
         ) END,
         CASE WHEN s.ok THEN (
           SELECT min(l.charged_from) FROM "ChargeLine" l
           WHERE l.customer_id = v_customer AND l.invoice_id = s.invoice_id AND l.retired = false
         ) END,
         CASE WHEN s.ok THEN (
           SELECT max(l.charged_to) FROM "ChargeLine" l
           WHERE l.customer_id = v_customer AND l.invoice_id = s.invoice_id AND l.retired = false
         ) END,
         -- The reason staff recorded, only while the invoice is set aside. Never who set it aside.
         (SELECT a.reason FROM "InvoiceSetAside" a
          WHERE a.id = invoice_set_aside_id(s.invoice_id) AND a.customer_id = v_customer)
  FROM shown s
  JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = v_customer
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = v_customer
  CROSS JOIN LATERAL (SELECT current_approval(v_customer, s.invoice_id)->>'party_id' AS id) party
  ORDER BY d.received_at DESC, s.invoice_number, s.invoice_id;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Overview inputs
-- ---------------------------------------------------------------------------

-- One row per invoice the customer may see (replaced originals are never listed), with the status the
-- Invoices list shows and its stage (Received, Being checked or Checked).
--
-- findings: the findings in the Overview stages, from portal_finding_view, so each carries the exact
-- record the invoice pages show:
--   validated  Validated (the fresh published run's finding) and Approved, not yet sent (the current
--              authorization's finding and amount; null while it is Being reviewed).
--   dispute    Under dispute: the authorization the latest send carried, never a newer unsent one.
--   accepted   Accepted or Partially recovered: the agreed amount, and the net recovered in its currency.
-- Each finding names its own run and convention, that run's recorded revision of this invoice, and
-- whether the latest published run holds an equivalent finding (same finding status and convention,
-- and finding_claim() equal: the same rule, lines, evidence, and amount). The portal server combines
-- findings only when they come from one run and convention, or all have that equivalent.
--
-- total_due and lines are the reviewed printed total and current line amounts that counted() reads.
-- They are returned only while the invoice is approved at its current review revision, is not set
-- aside, and has a finding in a stage whose run recorded that same revision. Otherwise they are null
-- and the portal discloses the invoice as left out. The portal server keeps them.
-- billed is the valid reviewed printed total of an approved invoice that is not set aside.
CREATE FUNCTION portal_overview(p_sub text)
RETURNS TABLE (
  invoice_id uuid,
  currency text,
  received_on date,
  status text,
  stage text,
  biller_kind text,
  billed numeric,
  review_revision text,
  total_due jsonb,
  lines jsonb,
  findings jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_customer uuid;
BEGIN
  v_customer := portal_reader_customer(p_sub);
  RETURN QUERY
  WITH published AS (
    SELECT p.id, p.page_records, portal_chosen_convention(p.page_records) AS convention
    FROM portal_published_run(v_customer) p
  ),
  staged AS (
    SELECT v.invoice_id,
           CASE
             WHEN v.label IN ('Validated', 'Approved') THEN 'validated'
             WHEN v.label = 'Under dispute' THEN 'dispute'
             ELSE 'accepted'
           END AS bucket,
           v.finding_status_id,
           v.finding_id,
           v.amount,
           v.currency,
           v.recovered
    FROM portal_finding_view(v_customer) v
    WHERE v.label IN ('Validated', 'Approved', 'Under dispute', 'Accepted', 'Partially recovered')
  ),
  shaped AS (
    SELECT s.invoice_id,
           jsonb_build_object(
             'bucket', s.bucket,
             'finding_status_id', s.finding_status_id,
             'run_id', f.processing_run_id,
             'convention', f.convention,
             'run_revision', r.page_records->'invoice_revisions'->>s.invoice_id::text,
             'published_equivalent', (
               published.id IS NOT NULL AND (
                 (f.processing_run_id = published.id AND f.convention = published.convention)
                 OR EXISTS (
                   SELECT 1 FROM "Finding" g
                   WHERE g.customer_id = v_customer
                     AND g.processing_run_id = published.id
                     AND g.finding_status_id = s.finding_status_id
                     AND g.convention = published.convention
                     AND g.convention = f.convention
                     AND finding_claim(g.id) = finding_claim(f.id)
                 )
               )
             ) IS TRUE,
             'published_revision', published.page_records->'invoice_revisions'->>s.invoice_id::text,
             'rule', f.rule,
             'line_ids', CASE WHEN jsonb_typeof(f.line_ids) = 'array' THEN f.line_ids ELSE '[]'::jsonb END,
             'evidence_fields', (
               SELECT COALESCE(jsonb_agg(item->>'field'), '[]'::jsonb)
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f.evidence) = 'array' THEN f.evidence ELSE '[]'::jsonb END) AS item
               WHERE jsonb_typeof(item->'field') = 'string'
             ),
             'amount', money_text(s.amount),
             'currency', s.currency,
             'recovered', s.recovered
           ) AS item
    FROM staged s
    JOIN "Finding" f ON f.id = s.finding_id AND f.customer_id = v_customer AND f.invoice_id = s.invoice_id
    JOIN "ProcessingRun" r ON r.id = f.processing_run_id AND r.customer_id = v_customer
    LEFT JOIN published ON true
  ),
  grouped AS (
    SELECT sh.invoice_id, jsonb_agg(sh.item ORDER BY sh.item->>'bucket', sh.item->>'finding_status_id') AS items
    FROM shaped sh
    GROUP BY sh.invoice_id
  )
  SELECT i.id,
         i.currency::text,
         (d.received_at AT TIME ZONE 'America/New_York')::date,
         shown.status,
         shown.stage,
         CASE WHEN approved.ok THEN (
           SELECT b.kind FROM "Biller" b
           WHERE b.customer_id = v_customer AND b.party_id = current_approval(v_customer, i.id)->>'party_id'
         ) END,
         CASE WHEN approved.ok AND aside.id IS NULL THEN (
           SELECT e.value::numeric FROM "ElementValue" e
           WHERE e.customer_id = v_customer AND e.invoice_id = i.id AND e.element_key = 'total_due'
             AND e.state = 'present' AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$'
         ) END,
         i.review_revision::text,
         CASE WHEN inputs.ok THEN (
           SELECT jsonb_build_object('state', e.state, 'text', e.text, 'value', e.value, 'page', e.page)
           FROM "ElementValue" e
           WHERE e.customer_id = v_customer AND e.invoice_id = i.id AND e.element_key = 'total_due'
         ) END,
         CASE WHEN inputs.ok THEN (
           SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.line_id, 'amount', money_text(l.amount)) ORDER BY l.line_id), '[]'::jsonb)
           FROM "ChargeLine" l
           WHERE l.customer_id = v_customer AND l.invoice_id = i.id AND l.retired = false
         ) END,
         COALESCE(g.items, '[]'::jsonb)
  FROM "Invoice" i
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = v_customer
  JOIN portal_invoice_view(v_customer) shown ON shown.invoice_id = i.id
  CROSS JOIN LATERAL (SELECT invoice_is_approved(v_customer, i.id) IS TRUE AS ok) approved
  CROSS JOIN LATERAL (SELECT invoice_set_aside_id(i.id) AS id) aside
  LEFT JOIN grouped g ON g.invoice_id = i.id
  -- The printed total and line amounts leave the database only while the invoice is approved at its
  -- current revision, is not set aside, and a finding in a stage was found on that same revision.
  -- After a correction clears the approval, only the findings themselves (as sent) come back.
  CROSS JOIN LATERAL (
    SELECT (
      approved.ok
      AND aside.id IS NULL
      AND g.items IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(g.items) AS it
        WHERE it->>'run_revision' = i.review_revision::text
      )
    ) IS TRUE AS ok
  ) inputs
  WHERE i.customer_id = v_customer
    AND invoice_replaced(i.id) IS FALSE
  ORDER BY i.id;
END
$fn$;

-- Account totals, per currency: money recovered only, from qualifying ledger entries less the reversals
-- of those exact entries. Every finding status of the customer's invoices counts, except a replaced
-- original's or a set-aside invoice's (H4 refuses to set aside an invoice with money history, and this
-- holds even if one were), so the total matches the ledger. Freshness does not gate it.
CREATE OR REPLACE FUNCTION portal_money_totals(p_sub text)
RETURNS TABLE (currency text, recovered numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_customer uuid;
BEGIN
  v_customer := portal_reader_customer(p_sub);
  RETURN QUERY
  SELECT r.currency::text, sum(r.amount)
  FROM "FindingStatus" s
  CROSS JOIN LATERAL portal_status_recovered(v_customer, s.id) r
  WHERE s.customer_id = v_customer
    AND invoice_replaced(s.invoice_id) IS FALSE
    AND invoice_set_aside_id(s.invoice_id) IS NULL
  GROUP BY r.currency
  ORDER BY r.currency;
END
$fn$;

-- ---------------------------------------------------------------------------
-- The legacy list keeps its columns, owner and grant. Its status is the stage, except Not audited.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION portal_invoice_rows()
RETURNS TABLE (invoice_number text, invoice_date date, currency text, status text, disputable numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_customer uuid := app_customer_id();
BEGIN
  IF v_customer IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT v.invoice_number,
         i.invoice_date,
         v.currency,
         CASE WHEN v.status = 'Not audited' THEN v.status ELSE v.stage END,
         NULL::numeric
  FROM portal_invoice_view(v_customer) v
  JOIN "Invoice" i ON i.id = v.invoice_id AND i.customer_id = v_customer
  ORDER BY v.invoice_number, v.invoice_id;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Owners and grants
-- ---------------------------------------------------------------------------

ALTER FUNCTION portal_overview(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoices(text, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_rows() OWNER TO dd_portal_reader;

REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

REVOKE ALL ON FUNCTION portal_overview(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoices(text, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portal_overview(text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_invoices(text, uuid) TO dd_portal;
