-- Portal money statuses: what a customer sees for each invoice and finding.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so the portal deploys. Wait for the deploy.
-- The worker and the staff app do not change.
-- In the window, the old portal build reads portal_invoice and portal_finding. Both keep their columns,
-- and now show only findings staff validated (the same rules as the new functions). Its invoice pages
-- still work by invoice number. A new portal build that runs before this migration gets an error page,
-- so apply the migration first.
--
-- Rules, in short:
-- * A finding is shown only from an exact record: the published run's finding for Validated, the
--   authorization's finding for Approved, the sent authorization's finding for Under dispute and
--   Closed, and the answered send's authorization for Accepted and Carrier declined.
-- * Validated and Approved need a published, finished, successful money-v1 rules run that kept the
--   finding after the time-limit policy and do not pursue. A sent finding stays visible whatever runs later.
-- * Recovered comes only from refund_confirmed, credit_issued and prepayment_reduction_confirmed ledger
--   entries, less the reversals of those exact entries, per finding and currency.
-- * dd_portal executes the portal_* functions that take the sub. It has no table grants.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dd_portal_reader') THEN
    RAISE EXCEPTION 'dd_portal_reader does not exist. Run prisma/create-portal-role.sql as the migration owner, then migrate.';
  END IF;
END
$$;

-- dd_portal_reader reads these only inside the functions it owns, each filtered by customer.
-- It cannot log in, and dd_portal is not a member of it.
GRANT SELECT ON TABLE
  "FindingStatus", "FindingAuthorization", "FindingSubmission", "LedgerEntry",
  "Document", "ChargeLine", "ElementValue", "Biller", "CustomerConfigVersion", "InvoiceReissue"
  TO dd_portal_reader;

-- The staff definitions the portal reuses, so both read the same meaning.
GRANT EXECUTE ON FUNCTION invoice_is_approved(uuid, uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION current_approval(uuid, uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION authorization_state(uuid, uuid, text) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION rules_run_is_fresh(uuid, uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION finding_claim(uuid) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION money_text(numeric) TO dd_portal_reader;
GRANT EXECUTE ON FUNCTION portal_upload_customer(text) TO dd_portal_reader;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;

-- ---------------------------------------------------------------------------
-- Runs
-- ---------------------------------------------------------------------------

-- A rules run the portal may show: finished, not failed, money-v1, and published by staff.
CREATE FUNCTION portal_run_published(p_customer uuid, p_run uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM "ProcessingRun" r
    WHERE r.id = p_run
      AND r.customer_id = p_customer
      AND r.kind = 'rules'
      AND r.finished_at IS NOT NULL
      AND jsonb_typeof(r.page_records) = 'object'
      AND (r.page_records->>'failed' IS DISTINCT FROM 'true') IS TRUE
      AND (r.page_records->>'money_policy' = 'money-v1') IS TRUE
      AND EXISTS (
        SELECT 1 FROM "AuditEvent" e
        WHERE e.customer_id = r.customer_id
          AND e.action = 'results_published'
          AND e.payload->>'processing_run_id' = r.id::text
      )
  );
$fn$;

-- The latest published run, when it is one the portal may show. No row otherwise: an older run is never used.
CREATE FUNCTION portal_published_run(p_customer uuid)
RETURNS TABLE (id uuid, started_at timestamptz, page_records jsonb)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT latest.id, latest.started_at, latest.page_records
  FROM (
    SELECT r.id, r.started_at, r.page_records
    FROM "ProcessingRun" r
    WHERE r.customer_id = p_customer
      AND r.kind = 'rules'
      AND r.finished_at IS NOT NULL
      AND COALESCE(r.page_records->>'failed', 'false') <> 'true'
      AND EXISTS (
        SELECT 1 FROM "AuditEvent" e
        WHERE e.customer_id = r.customer_id
          AND e.action = 'results_published'
          AND e.payload->>'processing_run_id' = r.id::text
      )
    ORDER BY r.started_at DESC, r.id DESC
    LIMIT 1
  ) latest
  WHERE portal_run_published(p_customer, latest.id);
$fn$;

-- One invoice's row in a run's per-convention amounts. Null when the run did not list it.
CREATE FUNCTION portal_run_item(p_records jsonb, p_convention text, p_invoice uuid) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT item
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(p_records->'invoices'->p_convention) = 'array' THEN p_records->'invoices'->p_convention ELSE '[]'::jsonb END
  ) AS item
  WHERE item->>'invoice_id' = p_invoice::text
  LIMIT 1;
$fn$;

-- True when a run lists the invoice in invoice_ids.
CREATE FUNCTION portal_run_lists(p_records jsonb, p_invoice uuid) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT jsonb_typeof(p_records->'invoice_ids') = 'array' AND (p_records->'invoice_ids') ? p_invoice::text;
$fn$;

-- Checked: the latest published run covers the invoice, is still fresh (rules_run_is_fresh: no invoice
-- correction, approval, or eligibility change since it ran), no newer finished run that lists it is
-- unpublished, and the latest run did not fail. The test portal_invoice_rows used, plus money-v1 and freshness.
CREATE FUNCTION portal_invoice_checked(p_customer uuid, p_invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM portal_published_run(p_customer) p
    WHERE portal_run_lists(p.page_records, p_invoice) IS TRUE
      AND rules_run_is_fresh(p_customer, p.id) IS TRUE
      AND NOT EXISTS (
        SELECT 1 FROM "ProcessingRun" newer
        WHERE newer.customer_id = p_customer
          AND newer.kind = 'rules'
          AND newer.finished_at IS NOT NULL
          AND (newer.started_at, newer.id) > (p.started_at, p.id)
          AND portal_run_lists(newer.page_records, p_invoice) IS TRUE
          AND NOT EXISTS (
            SELECT 1 FROM "AuditEvent" e
            WHERE e.customer_id = newer.customer_id
              AND e.action = 'results_published'
              AND e.payload->>'processing_run_id' = newer.id::text
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ProcessingRun" latest
        WHERE latest.id = (
            SELECT r2.id FROM "ProcessingRun" r2
            WHERE r2.customer_id = p_customer AND r2.kind = 'rules'
            ORDER BY r2.started_at DESC, r2.id DESC
            LIMIT 1
          )
          AND latest.finished_at IS NOT NULL
          AND latest.page_records->>'failed' = 'true'
      )
  );
$fn$;

-- Received, Being checked, or Checked: the stages portal_invoice_rows has always shown. An approved
-- invoice that is not Checked (for example the checks went stale) is Being checked.
CREATE FUNCTION portal_invoice_stage(p_customer uuid, p_invoice uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE
    WHEN portal_invoice_checked(p_customer, p_invoice) THEN 'Checked'
    WHEN EXISTS (
      SELECT 1 FROM "ProcessingRun" r
      WHERE r.customer_id = i.customer_id
        AND r.finished_at IS NULL
        AND (r.invoice_id = i.id OR r.document_id = i.document_id OR r.kind IN ('rules', 'report'))
    )
    OR (i.unresolved IS NOT NULL AND jsonb_typeof(i.unresolved) = 'array' AND jsonb_array_length(i.unresolved) > 0)
    OR invoice_is_approved(i.customer_id, i.id) IS TRUE
    OR EXISTS (
      SELECT 1 FROM "ProcessingRun" latest
      WHERE latest.id = (
          SELECT r2.id FROM "ProcessingRun" r2
          WHERE r2.customer_id = i.customer_id AND r2.kind = 'rules'
          ORDER BY r2.started_at DESC, r2.id DESC
          LIMIT 1
        )
        AND latest.finished_at IS NOT NULL
        AND latest.page_records->>'failed' = 'true'
    )
    OR EXISTS (
      SELECT 1 FROM "ProcessingRun" r
      WHERE r.customer_id = i.customer_id
        AND r.kind = 'rules'
        AND r.finished_at IS NOT NULL
        AND portal_run_lists(r.page_records, i.id) IS TRUE
    )
    THEN 'Being checked'
    ELSE 'Received'
  END
  FROM "Invoice" i
  WHERE i.id = p_invoice AND i.customer_id = p_customer;
$fn$;

-- ---------------------------------------------------------------------------
-- Findings
-- ---------------------------------------------------------------------------

-- A finding the portal may show from its own run: that run is published and money-v1, the finding has a
-- convention, it passed the time-limit policy the run recorded, and the run kept its invoice
-- (not do not pursue, not replaced).
CREATE FUNCTION portal_finding_counts(p_customer uuid, p_finding uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1
    FROM "Finding" f
    JOIN "ProcessingRun" r ON r.id = f.processing_run_id AND r.customer_id = f.customer_id
    CROSS JOIN LATERAL (SELECT portal_run_item(r.page_records, f.convention, f.invoice_id) AS item) listed
    WHERE f.id = p_finding
      AND f.customer_id = p_customer
      AND portal_run_published(p_customer, r.id)
      AND f.convention IN ('day0', 'day1')
      AND (r.page_records->>'time_limit_policy' IS NULL OR f.time_limit IN ('open', 'contract'))
      AND listed.item IS NOT NULL
      AND (listed.item->>'do_not_pursue' IS DISTINCT FROM 'true') IS TRUE
      AND COALESCE(listed.item->>'superseded_by', '') = ''
  );
$fn$;

-- Money received on one finding status, per currency: qualifying entries less the reversals of those
-- exact entries. A reversal counts in the currency of the entry it undoes. The staff totals read the same.
CREATE FUNCTION portal_status_recovered(p_customer uuid, p_status uuid)
RETURNS TABLE (currency text, amount numeric)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT COALESCE(t.currency, l.currency)::text,
         sum(CASE WHEN l.kind = 'reversed' THEN -l.amount ELSE l.amount END)
  FROM "LedgerEntry" l
  LEFT JOIN "LedgerEntry" t ON t.id = l.reverses_entry_id AND t.customer_id = l.customer_id
  WHERE l.customer_id = p_customer
    AND l.finding_status_id = p_status
    AND (
      l.kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed')
      OR (l.kind = 'reversed' AND t.kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed'))
    )
  GROUP BY 1
  ORDER BY 1;
$fn$;

-- One row per finding status a customer may see. Status rows that are identified, or dropped and never
-- sent, or whose record is missing, are left out. step orders the labels for the invoice status.
-- amount_note: being_reviewed (the authorization no longer matches the latest checks), or
-- to_be_confirmed (the record has no amount). Either way amount is null and is never added up.
CREATE FUNCTION portal_finding_view(p_customer uuid)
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

-- ---------------------------------------------------------------------------
-- Invoices
-- ---------------------------------------------------------------------------

-- One row per invoice. status is the customer's label. stage is Received, Being checked, or Checked.
-- recovered: per currency, once per finding status. There is no summed open amount: findings can
-- overlap (R1 and R2 on one invoice, R3 and R4 on one line), and only money-v1 counted() may total them.
CREATE FUNCTION portal_invoice_view(p_customer uuid)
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
  )
  SELECT m.id,
         m.invoice_number::text,
         m.currency::text,
         m.stage,
         (CASE
           WHEN rolled.shown > 0 AND rolled.any_money AND rolled.all_settled THEN 'Recovered'
           WHEN rolled.shown > 0 AND rolled.any_money THEN 'Partially recovered'
           WHEN rolled.shown > 0 AND rolled.all_closed THEN 'Closed'
           WHEN rolled.shown > 0 THEN rolled.furthest
           WHEN m.stage <> 'Checked' THEN m.stage
           WHEN (m.item->>'do_not_pursue' = 'true') IS TRUE THEN 'Not pursued'
           WHEN COALESCE(m.item->>'superseded_by', '') <> '' THEN 'Replaced'
           -- TODO(H4): also require NOT invoice_replaced() and that the invoice is not set aside,
           -- once the H4 migration adds them. Until then a live reissue link is the replaced test.
           WHEN invoice_is_approved(p_customer, m.id) IS TRUE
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

-- ---------------------------------------------------------------------------
-- What dd_portal calls. Each takes the verified sub, resolves the customer again, and refuses
-- a sub that does not match the transaction's customer.
-- ---------------------------------------------------------------------------

CREATE FUNCTION portal_reader_customer(p_sub text) RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  found_customer uuid;
BEGIN
  found_customer := portal_upload_customer(p_sub);
  IF found_customer IS NULL THEN
    RAISE EXCEPTION 'Sign in again.' USING ERRCODE = '42501';
  END IF;
  RETURN found_customer;
END
$fn$;

-- The invoice list, or one invoice when p_invoice is given. Values read from the invoice show only
-- once the invoice is approved: invoice date, container, carrier, total, and charge dates.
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
  charged_to date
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
         ) END
  FROM shown s
  JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = v_customer
  JOIN "Document" d ON d.id = i.document_id AND d.customer_id = v_customer
  CROSS JOIN LATERAL (SELECT current_approval(v_customer, s.invoice_id)->>'party_id' AS id) party
  ORDER BY d.received_at DESC, s.invoice_number, s.invoice_id;
END
$fn$;

-- The findings a customer may see on one invoice. The rule, reason, currency, and page come from the
-- same finding record as the amount. No notes, reasons for a drop, reply references, or staff names.
CREATE FUNCTION portal_invoice_findings(p_sub text, p_invoice uuid)
RETURNS TABLE (
  title text,
  rule text,
  rule_version integer,
  reason text,
  page integer,
  status text,
  amount numeric,
  amount_note text,
  currency text,
  recovered jsonb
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
  SELECT portal_rule_title(f.rule),
         f.rule::text,
         f.rule_version,
         regexp_replace(f.explain, '\mR[1-5]\M', '', 'g')::text,
         (
           SELECT min((item->>'page')::integer)
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f.evidence) = 'array' THEN f.evidence ELSE '[]'::jsonb END) AS item
           WHERE item->>'page' ~ '^[1-9][0-9]{0,5}$'
         ),
         v.label,
         v.amount,
         v.amount_note,
         v.currency,
         v.recovered
  FROM portal_finding_view(v_customer) v
  JOIN "Finding" f ON f.id = v.finding_id AND f.customer_id = v_customer
  WHERE v.invoice_id = p_invoice
  ORDER BY v.step DESC, f.rule, v.finding_status_id;
END
$fn$;

-- Account totals, per currency: money recovered only. No open amount is summed here, because findings
-- can overlap. Overlap-safe totals built on money-v1 come with the Overview.
CREATE FUNCTION portal_money_totals(p_sub text)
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
  WITH findings AS (
    SELECT * FROM portal_finding_view(v_customer)
  ),
  back AS (
    SELECT r.currency, sum(r.amount) AS amount
    FROM findings f
    CROSS JOIN LATERAL portal_status_recovered(v_customer, f.finding_status_id) r
    GROUP BY r.currency
  )
  SELECT b.currency::text, b.amount
  FROM back b
  ORDER BY b.currency;
END
$fn$;

-- The customer's name for a rule. The same words portal_finding has always used.
CREATE FUNCTION portal_rule_title(p_rule text) RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT CASE p_rule
    WHEN 'R1' THEN 'Missing information'
    WHEN 'R2' THEN 'Late invoice'
    WHEN 'R3' THEN 'Free time'
    WHEN 'R4' THEN 'Arithmetic'
    WHEN 'R5' THEN 'Duplicate charge'
    WHEN 'manual' THEN 'Reviewer note'
    ELSE 'Invoice correction'
  END;
$fn$;

-- ---------------------------------------------------------------------------
-- The old views keep their columns for portal builds deployed before this one.
-- They now read the same rows as the new functions, so neither shows an unvalidated finding.
-- disputable is always null now: a sum of overlapping findings would count money twice.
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
         v.stage,
         NULL::numeric
  FROM portal_invoice_view(v_customer) v
  JOIN "Invoice" i ON i.id = v.invoice_id AND i.customer_id = v_customer
  ORDER BY v.invoice_number, v.invoice_id;
END
$fn$;

CREATE OR REPLACE FUNCTION portal_finding_rows()
RETURNS TABLE (invoice_number text, title text, plain_text text, currency text)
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
  SELECT i.invoice_number::text,
         portal_rule_title(f.rule),
         regexp_replace(f.explain, '\mR[1-5]\M', '', 'g')::text,
         f.currency::text
  FROM portal_finding_view(v_customer) v
  JOIN "Finding" f ON f.id = v.finding_id AND f.customer_id = v_customer
  JOIN "Invoice" i ON i.id = v.invoice_id AND i.customer_id = v_customer
  ORDER BY i.invoice_number, f.explain, f.id;
END
$fn$;

-- ---------------------------------------------------------------------------
-- Owners and grants
-- ---------------------------------------------------------------------------

ALTER FUNCTION portal_run_published(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_published_run(uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_run_item(jsonb, text, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_run_lists(jsonb, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_checked(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_stage(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_finding_counts(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_status_recovered(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_finding_view(uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_view(uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_reader_customer(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_rule_title(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoices(text, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_findings(text, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_money_totals(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_invoice_rows() OWNER TO dd_portal_reader;
ALTER FUNCTION portal_finding_rows() OWNER TO dd_portal_reader;

REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

REVOKE ALL ON FUNCTION portal_run_published(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_published_run(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_run_item(jsonb, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_run_lists(jsonb, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoice_checked(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoice_stage(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_finding_counts(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_status_recovered(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_finding_view(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoice_view(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_reader_customer(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_rule_title(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoices(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_invoice_findings(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_money_totals(text) FROM PUBLIC;

-- dd_portal executes the three sub-taking reads, and still selects from the old views.
GRANT EXECUTE ON FUNCTION portal_invoices(text, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_invoice_findings(text, uuid) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_money_totals(text) TO dd_portal;
