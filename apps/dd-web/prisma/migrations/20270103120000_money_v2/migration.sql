-- money-v2: each wrongly charged day is counted once (R3 free time and R5 overlap on different days), and an
-- amount that can't be proven holds the invoice instead of asking for less.
--
-- 1. Finding.day_amounts: the days behind an R3 or R5 amount. Null on every older row; never backfilled. It is not
--    part of finding_claim, so a customer's approval of a finding stands.
-- 2. The database checks those days itself against the stored charge lines, and each overlapping day against the
--    earlier invoice that billed it (finding_days_add_up).
-- 3. One hold check, over every counted finding that is not dropped, inside dispute_draft_basis. Storing a draft, preparing a package or a resend, and starting a
--    send all go through it, so a held invoice is refused at each step, also when the hold appears after the
--    customer approved.
-- 4. dispute_money_check: with an R3 and an R5 finding in one email it works out the amount from the day records
--    and refuses any other figure, higher or lower.
-- 5. New work needs a money-v2 run: approve, authorize, publish, export, draft, prepare, send. What was published
--    or sent under money-v1 keeps showing in the portal.
-- 6. The portal reads a sent finding from the email's own draft, and an approved finding that is not sent from the
--    published checks when its claim is the same. So each amount is counted under the policy it was asked for with.
--
-- Rollout (owner): stop the worker, apply this migration, merge, deploy the worker, then for each customer run the
-- checks again and publish, then `pnpm disputes reconcile`. From this migration until a customer has fresh
-- published checks, nothing can be approved, published, exported or sent for them.

-- ---------------------------------------------------------------------------
-- 1. The day records.
-- ---------------------------------------------------------------------------
ALTER TABLE "Finding" ADD COLUMN "day_amounts" JSONB;
ALTER TABLE "Finding" ADD CONSTRAINT "Finding_day_amounts_check"
  CHECK ("day_amounts" IS NULL OR ("rule" IN ('R3', 'R5') AND jsonb_typeof("day_amounts") = 'array'));

-- Drafts written from a money-v1 run stay as they are.
ALTER TABLE "DisputeDraftVersion" DROP CONSTRAINT "DisputeDraftVersion_policy_check";
ALTER TABLE "DisputeDraftVersion" ADD CONSTRAINT "DisputeDraftVersion_policy_check" CHECK (
  money_policy IN ('money-v1', 'money-v2') AND basis_policy = 'dispute-basis-v1' AND convention IN ('day0', 'day1')
  AND template_version ~ '^[a-z0-9-]{1,60}$' AND basis_sha256 ~ '^[0-9a-f]{64}$'
  AND cardinality(change_reasons) >= 1 AND char_length(change_summary) BETWEEN 1 AND 2000
);

-- ---------------------------------------------------------------------------
-- 2. The database's own check of the day records. It reads the stored charge lines and never trusts the app.
-- ---------------------------------------------------------------------------

-- One row per day a finding records. A malformed entry comes back with nulls, which every caller refuses.
CREATE FUNCTION finding_day_rows(p_finding uuid) RETURNS TABLE (day text, amount numeric, earlier_invoice text)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE WHEN item->>'day' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN item->>'day' END,
         CASE WHEN item->>'amount' ~ '^[0-9]{1,10}\.[0-9]{2}$' THEN (item->>'amount')::numeric END,
         item->>'earlier_invoice_id'
  FROM "Finding" f
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.day_amounts) = 'array' THEN f.day_amounts ELSE '[]'::jsonb END) AS item
  WHERE f.id = p_finding
$$;

-- True only when the days prove the finding's amount:
--   R3  every day its lines bill is there once, and the printed line amounts minus the owed amounts is the amount.
--   R5  each day is there once, inside its line, and the days at the line's stored rate is the amount. Each day
--       names an earlier invoice of this customer from the same carrier, with an earlier date and a line that bills
--       the same container and charge on that day. Contract prices and tiers are not worked out again here.
-- Anything else, including a missing record, is false.
CREATE FUNCTION finding_days_add_up(p_finding uuid) RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  f "Finding"%ROWTYPE;
  v_named integer;
  v_lines integer;
  v_line_sum numeric;
  v_billed integer;
  v_billed_distinct integer;
  v_days integer;
  v_distinct integer;
  v_outside integer;
  v_day_sum numeric;
  v_rate_wrong integer;
  v_rate_sum numeric;
  v_not_repeated integer;
BEGIN
  SELECT * INTO f FROM "Finding" WHERE id = p_finding;
  IF NOT FOUND OR (f.rule IN ('R3', 'R5')) IS NOT TRUE OR jsonb_typeof(f.day_amounts) IS DISTINCT FROM 'array'
     OR jsonb_typeof(f.line_ids) IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  SELECT count(DISTINCT x) INTO v_named FROM jsonb_array_elements_text(f.line_ids) x;
  SELECT count(*), sum(l.amount) INTO v_lines, v_line_sum
  FROM "ChargeLine" l
  WHERE l.customer_id = f.customer_id AND l.invoice_id = f.invoice_id AND l.retired = false
    AND l.line_id IN (SELECT jsonb_array_elements_text(f.line_ids));
  IF v_named = 0 OR v_named IS DISTINCT FROM v_lines OR (f.rule = 'R5' AND v_lines <> 1) THEN
    RETURN false;
  END IF;

  -- The billed days are written out from the lines and compared as text, so no stored text is ever read as a date.
  WITH billed AS (
    SELECT to_char(d, 'YYYY-MM-DD') AS day, l.rate
    FROM "ChargeLine" l
    CROSS JOIN LATERAL generate_series(l.charged_from::timestamp, l.charged_to::timestamp, interval '1 day') d
    WHERE l.customer_id = f.customer_id AND l.invoice_id = f.invoice_id AND l.retired = false
      AND l.line_id IN (SELECT jsonb_array_elements_text(f.line_ids))
  ),
  recorded AS (
    SELECT r.day, r.amount FROM finding_day_rows(p_finding) r
  )
  SELECT (SELECT count(*) FROM billed),
         (SELECT count(DISTINCT day) FROM billed),
         (SELECT count(*) FROM recorded),
         (SELECT count(DISTINCT day) FROM recorded WHERE amount IS NOT NULL),
         (SELECT count(*) FROM recorded r WHERE r.day IS NULL OR NOT EXISTS (SELECT 1 FROM billed b WHERE b.day = r.day)),
         (SELECT sum(amount) FROM recorded),
         (SELECT count(*) FROM recorded r JOIN billed b ON b.day = r.day WHERE r.amount IS DISTINCT FROM b.rate),
         (SELECT sum(b.rate) FROM recorded r JOIN billed b ON b.day = r.day)
  INTO v_billed, v_billed_distinct, v_days, v_distinct, v_outside, v_day_sum, v_rate_wrong, v_rate_sum;

  IF v_days = 0 OR v_days <> v_distinct OR v_outside <> 0 OR v_billed <> v_billed_distinct THEN
    RETURN false;
  END IF;
  IF f.rule = 'R3' THEN
    RETURN (v_days = v_billed AND v_line_sum - v_day_sum = f.disputable_amount) IS TRUE;
  END IF;
  IF (v_rate_wrong = 0 AND v_rate_sum = f.disputable_amount) IS NOT TRUE THEN
    RETURN false;
  END IF;

  WITH own AS (
    SELECT l.container, l.charge, i.currency, current_approval(i.customer_id, i.id)->>'party_id' AS party,
           (SELECT e.value FROM "ElementValue" e
            WHERE e.customer_id = i.customer_id AND e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present') AS dated
    FROM "Invoice" i
    JOIN "ChargeLine" l ON l.customer_id = i.customer_id AND l.invoice_id = i.id AND l.retired = false
    WHERE i.id = f.invoice_id AND i.customer_id = f.customer_id AND l.line_id = f.line_ids->>0
  )
  SELECT count(*) INTO v_not_repeated
  FROM finding_day_rows(p_finding) r
  WHERE NOT EXISTS (
    SELECT 1
    FROM own
    JOIN "Invoice" i ON i.customer_id = f.customer_id AND i.id::text = r.earlier_invoice AND i.id <> f.invoice_id
                    AND i.currency = own.currency
    JOIN "ElementValue" e ON e.customer_id = i.customer_id AND e.invoice_id = i.id AND e.element_key = 'invoice_date' AND e.state = 'present'
    JOIN "ChargeLine" l ON l.customer_id = i.customer_id AND l.invoice_id = i.id AND l.retired = false AND l.amount > 0
                       AND l.container = own.container AND l.charge = own.charge
    WHERE current_approval(i.customer_id, i.id)->>'party_id' = own.party
      -- Dates are stored as YYYY-MM-DD, so they compare as text. Anything else is refused.
      AND e.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND own.dated ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND e.value < own.dated
      AND r.day BETWEEN to_char(l.charged_from, 'YYYY-MM-DD') AND to_char(l.charged_to, 'YYYY-MM-DD')
  );
  RETURN v_not_repeated = 0;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Holds.
-- ---------------------------------------------------------------------------

-- The findings a hold is judged on: every finding of the run that counts and is not dropped, validated or not.
-- The staff page, drafts, packages, sends and the portal all use this one list.
CREATE FUNCTION run_counted_findings(p_customer uuid, p_run uuid, p_convention text, p_invoice uuid) RETURNS uuid[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT ARRAY(
    SELECT f.id FROM "Finding" f
    LEFT JOIN "FindingStatus" s ON s.id = f.finding_status_id AND s.customer_id = f.customer_id
    WHERE f.customer_id = p_customer AND f.invoice_id = p_invoice AND f.processing_run_id = p_run
      AND f.convention = p_convention
      AND f.time_limit IN ('open', 'contract')
      AND s.status IS DISTINCT FROM 'dropped'
    ORDER BY f.id
  )
$$;

-- Why no amount is established for one invoice, as a list of reasons; an empty list means none.
-- p_item is the invoice's entry in the run, and p_findings comes from run_counted_findings:
--   overlap_amount, overlap_same_date  found by the checks and stored in the run. They hold whichever findings there
--                                      are: only one initial dispute can be sent for an invoice.
--   short_total                        the printed total is below the printed lines, with an R3, R4 or R5 finding.
--                                      R1 and R2 on their own are not held.
--   day_records                        an R3 or R5 finding whose days do not add up, or a run with no hold record.
CREATE FUNCTION dispute_amount_hold(p_customer uuid, p_invoice uuid, p_item jsonb, p_findings uuid[]) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reasons jsonb := '[]'::jsonb;
  v_stored jsonb := p_item->'hold';
  v_printed numeric;
  v_lines numeric;
BEGIN
  -- The run must say, for this invoice, that nothing holds it or what does. Silence is never "not held".
  IF v_stored IS NULL OR (jsonb_typeof(v_stored) <> 'null' AND (
       jsonb_typeof(v_stored->'reasons') IS DISTINCT FROM 'array' OR v_stored->'reasons' = '[]'::jsonb)) THEN
    RETURN jsonb_build_array(jsonb_build_object('code', 'day_records'));
  END IF;
  -- short_total and day_records are judged again below on the findings passed in. Any other stored reason stands,
  -- one this function does not know included.
  IF jsonb_typeof(v_stored) = 'object' THEN
    SELECT COALESCE(jsonb_agg(r), '[]'::jsonb) INTO v_reasons
    FROM jsonb_array_elements(v_stored->'reasons') r
    WHERE (r->>'code' IN ('short_total', 'day_records')) IS NOT TRUE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM "Finding" f WHERE f.id = ANY (p_findings) AND f.rule IN ('R3', 'R4', 'R5')) THEN
    RETURN v_reasons;
  END IF;
  -- No valid printed total means no money at all: dispute_money_check refuses the amount, so nothing to hold here.
  SELECT e.value::numeric INTO v_printed FROM "ElementValue" e
  WHERE e.customer_id = p_customer AND e.invoice_id = p_invoice AND e.element_key = 'total_due' AND e.state = 'present'
    AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$';
  SELECT sum(l.amount) INTO v_lines FROM "ChargeLine" l
  WHERE l.customer_id = p_customer AND l.invoice_id = p_invoice AND l.retired = false;
  IF v_printed IS NOT NULL AND (v_printed >= v_lines) IS NOT TRUE THEN
    RETURN v_reasons || jsonb_build_array(jsonb_build_object(
      'code', 'short_total', 'total', money_text(v_printed), 'lines', money_text(v_lines)));
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Finding" f
    WHERE f.id = ANY (p_findings) AND f.rule IN ('R3', 'R5') AND finding_days_add_up(f.id) IS NOT TRUE
  ) THEN
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'day_records'));
  END IF;
  RETURN v_reasons;
END;
$$;

-- The held invoices of one money-v2 run, for the staff page and reports: the reasons and the dispute deadline.
CREATE FUNCTION run_amount_holds(p_customer uuid, p_run uuid)
RETURNS TABLE (invoice_id uuid, convention text, reasons jsonb, deadline jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT held.invoice_id, held.convention, held.reasons, dispute_deadline(p_customer, held.invoice_id)
  FROM (
    SELECT i.id AS invoice_id, c.convention,
           dispute_amount_hold(p_customer, i.id, item, run_counted_findings(p_customer, r.id, c.convention, i.id)) AS reasons
    FROM "ProcessingRun" r
    CROSS JOIN (VALUES ('day0'), ('day1')) AS c(convention)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.page_records->'invoices'->c.convention) = 'array'
           THEN r.page_records->'invoices'->c.convention ELSE '[]'::jsonb END
    ) AS item
    JOIN "Invoice" i ON i.customer_id = p_customer AND i.id::text = item->>'invoice_id'
    WHERE r.id = p_run AND r.customer_id = p_customer AND r.kind = 'rules'
      AND (r.page_records->>'money_policy' = 'money-v2') IS TRUE
      AND (item->>'do_not_pursue' IS DISTINCT FROM 'true')
      AND COALESCE(item->>'superseded_by', '') = ''
  ) held
  WHERE held.reasons <> '[]'::jsonb
  ORDER BY held.invoice_id, held.convention
$$;

-- The one eligibility rule for drafts, packages and sends. Two changes: money-v2 only, and a held invoice is refused.
CREATE OR REPLACE FUNCTION dispute_draft_basis(p_customer uuid, p_invoice uuid) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice "Invoice"%ROWTYPE;
  v_run "ProcessingRun"%ROWTYPE;
  v_eligibility text;
  v_convention text;
  v_item jsonb;
  v_approval jsonb;
  v_party text;
  v_kind text;
  v_findings jsonb;
  v_excluded jsonb;
  v_contracts jsonb;
  v_basis jsonb;
  v_holds jsonb;
BEGIN
  SELECT * INTO v_invoice FROM "Invoice" WHERE id = p_invoice AND customer_id = p_customer;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_found');
  END IF;
  IF invoice_replaced(p_invoice) IS NOT FALSE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_replaced');
  END IF;
  IF invoice_set_aside_id(p_invoice) IS NOT NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_set_aside');
  END IF;
  IF invoice_is_approved(p_customer, p_invoice) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_approved');
  END IF;

  -- The latest finished rules run only, ordered as rules_run_is_fresh orders it. Never an older run.
  SELECT * INTO v_run FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_checks');
  END IF;
  IF jsonb_typeof(v_run.page_records) IS DISTINCT FROM 'object'
     OR COALESCE(v_run.page_records->>'failed', 'false') <> 'false' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_failed');
  END IF;
  -- The code name is older than money-v2: it means "not the money policy in use".
  IF (v_run.page_records->>'money_policy' = 'money-v2') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_money_v1');
  END IF;
  IF rules_run_is_fresh(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_stale');
  END IF;
  IF portal_run_published(p_customer, v_run.id) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'checks_not_published');
  END IF;
  IF portal_run_lists(v_run.page_records, p_invoice) IS NOT TRUE
     OR (v_run.page_records->'invoice_revisions'->>p_invoice::text) IS DISTINCT FROM v_invoice.review_revision::text THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;

  v_convention := portal_chosen_convention(v_run.page_records);
  v_item := portal_run_item(v_run.page_records, v_convention, p_invoice);
  IF v_item IS NULL THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'invoice_not_in_checks');
  END IF;
  IF (v_item->>'do_not_pursue' IS DISTINCT FROM 'true') IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'do_not_pursue');
  END IF;
  IF COALESCE(v_item->>'superseded_by', '') <> '' THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'superseded_by_reissue');
  END IF;

  -- Carrier invoices only: the kind stored for the approved carrier in the settings the run used.
  v_approval := current_approval(p_customer, p_invoice);
  v_party := v_approval->>'party_id';
  SELECT cv.config->'billing_party_kinds'->>v_party INTO v_kind
  FROM "CustomerConfigVersion" cv
  WHERE cv.customer_id = p_customer AND cv.version::text = v_run.page_records->>'settings_version';
  IF v_party IS NULL OR (v_kind IN ('ocean_carrier', 'nvocc')) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'not_a_carrier_invoice');
  END IF;

  WITH candidates AS (
    SELECT f.id AS finding_id, f.finding_status_id, f.rule, f.disputable_amount, f.currency, f.contract_version_id,
           f.party_kind, s.status, s.sent_authorization_id,
           portal_finding_counts(p_customer, f.id) AS counts,
           EXISTS (SELECT 1 FROM "FindingSubmission" fs WHERE fs.finding_status_id = s.id AND fs.customer_id = p_customer) AS ever_sent,
           CASE WHEN s.status = 'approved' THEN authorization_state(p_customer, s.id, v_convention) END AS auth_state
    FROM "Finding" f
    JOIN "FindingStatus" s ON s.id = f.finding_status_id AND s.customer_id = f.customer_id AND s.invoice_id = f.invoice_id
    WHERE f.customer_id = p_customer AND f.invoice_id = p_invoice AND f.processing_run_id = v_run.id
      AND f.convention = v_convention
  ),
  judged AS (
    SELECT c.*,
           CASE
             WHEN c.counts IS NOT TRUE THEN 'not_counted'
             WHEN c.party_kind IS NOT NULL AND c.party_kind NOT IN ('ocean_carrier', 'nvocc') THEN 'not_a_carrier_finding'
             WHEN c.rule NOT IN ('R1', 'R2', 'R3', 'R4', 'R5', 'manual') THEN 'unknown_rule'
             WHEN c.ever_sent OR c.sent_authorization_id IS NOT NULL THEN 'already_sent'
             WHEN c.status = 'validated' THEN NULL
             WHEN c.status = 'approved' AND c.auth_state = 'current' THEN NULL
             WHEN c.status = 'approved' THEN 'authorization_' || COALESCE(c.auth_state, 'unknown')
             ELSE 'status_' || c.status
           END AS excluded_reason
    FROM candidates c
  )
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id,
      'finding_id', j.finding_id,
      'status', j.status,
      'authorization_id', CASE WHEN j.status = 'approved' THEN current_authorization_id(j.finding_status_id) END,
      'claim', finding_claim(j.finding_id)
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(jsonb_build_object(
      'finding_status_id', j.finding_status_id, 'finding_id', j.finding_id, 'reason', j.excluded_reason
    ) ORDER BY j.finding_status_id) FILTER (WHERE j.excluded_reason IS NOT NULL), '[]'::jsonb),
    COALESCE(jsonb_agg(DISTINCT j.contract_version_id) FILTER (WHERE j.excluded_reason IS NULL AND j.contract_version_id IS NOT NULL), '[]'::jsonb)
  INTO v_findings, v_excluded, v_contracts
  FROM judged j;

  IF jsonb_array_length(v_findings) = 0 THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'no_eligible_findings', 'excluded', v_excluded);
  END IF;

  -- An amount that can't be proven: no draft, no package, no send. The reasons and the deadline go with the refusal.
  -- Judged on every counted finding that is not dropped, also one this email would leave out. The amount itself is
  -- worked out from the included findings only.
  v_holds := dispute_amount_hold(p_customer, p_invoice, v_item, run_counted_findings(p_customer, v_run.id, v_convention, p_invoice));
  IF (v_holds = '[]'::jsonb) IS NOT TRUE THEN
    RETURN jsonb_build_object('eligible', false, 'reason', 'amount_held', 'holds', v_holds,
                              'deadline', dispute_deadline(p_customer, p_invoice), 'excluded', v_excluded);
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', cv.id, 'effective_to', cv.effective_to, 'superseded_by', cv.superseded_by
         ) ORDER BY cv.id), '[]'::jsonb)
  INTO v_contracts
  FROM "ContractVersion" cv
  WHERE cv.customer_id = p_customer AND cv.id IN (SELECT (x #>> '{}')::uuid FROM jsonb_array_elements(v_contracts) x);

  SELECT eligibility_revision::text INTO v_eligibility FROM "Customer" WHERE id = p_customer;

  v_basis := jsonb_build_object(
    'policy', 'dispute-basis-v1',
    'customer_id', p_customer,
    'eligibility_revision', v_eligibility,
    'invoice', jsonb_build_object(
      'id', v_invoice.id,
      'document_id', v_invoice.document_id,
      'review_revision', v_invoice.review_revision::text,
      'approved_event_id', v_invoice.approved_event_id,
      'party_id', v_party,
      'party_kind', v_kind,
      'currency', v_invoice.currency
    ),
    'run', jsonb_build_object(
      'id', v_run.id,
      'convention', v_convention,
      'money_policy', v_run.page_records->>'money_policy',
      'settings_version', v_run.page_records->>'settings_version',
      -- A run that was held only because of findings dropped since counted 0.00. Its ceiling is what the findings
      -- that are left can come to.
      'disputable', COALESCE(v_item->'hold'->>'ceiling', v_item->>'disputable')
    ),
    'findings', v_findings,
    'contract_versions', v_contracts,
    'contact', dispute_contact_resolution(p_customer, p_invoice, v_party),
    'deadline', dispute_deadline(p_customer, p_invoice),
    'representation', jsonb_build_object(
      'legal_name_id', customer_legal_name_id(p_customer),
      'authorization_id', customer_authorization_id(p_customer)
    )
  );
  RETURN jsonb_build_object(
    'eligible', true,
    'reason', NULL,
    'basis', v_basis,
    'sha256', encode(sha256(convert_to(v_basis::text, 'UTF8')), 'hex'),
    'excluded', v_excluded
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. The amount limits of a stored draft.
-- ---------------------------------------------------------------------------

-- The R3, R4 and R5 amount of these findings, from the day records and the stored lines. The same rule as dd-core
-- counted() under money-v2 (a test compares them): the R3 amount, plus what R3 still left as owed for each day an R5
-- finding covers, never less than the line findings on their own, capped at the lines; then R4's total mismatch,
-- capped at the printed total. Null when it can't be worked out, and null is refused.
CREATE FUNCTION dispute_counted_amount(p_customer uuid, p_invoice uuid, p_printed numeric, p_findings uuid[]) RETURNS numeric
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_free "Finding"%ROWTYPE;
  v_count integer;
  v_left numeric;
  v_missing integer;
  v_alone numeric;
  v_other numeric;
  v_mismatch numeric;
  v_lines numeric;
BEGIN
  SELECT count(*) INTO v_count FROM "Finding"
  WHERE id = ANY (p_findings) AND customer_id = p_customer AND invoice_id = p_invoice AND rule = 'R3';
  IF v_count <> 1 OR p_printed IS NULL OR EXISTS (
    SELECT 1 FROM "Finding" f
    WHERE f.id = ANY (p_findings) AND f.rule IN ('R3', 'R5') AND finding_days_add_up(f.id) IS NOT TRUE
  ) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_free FROM "Finding"
  WHERE id = ANY (p_findings) AND customer_id = p_customer AND invoice_id = p_invoice AND rule = 'R3';

  WITH overlap AS (
    -- Each overlapping day once, however many findings cover it, and only on the lines R3 priced.
    SELECT DISTINCT d.day
    FROM "Finding" f
    CROSS JOIN LATERAL finding_day_rows(f.id) d
    WHERE f.id = ANY (p_findings) AND f.rule = 'R5' AND v_free.line_ids @> f.line_ids
  )
  SELECT COALESCE(sum(owed.amount), 0), count(*) FILTER (WHERE owed.amount IS NULL) INTO v_left, v_missing
  FROM overlap o
  LEFT JOIN finding_day_rows(v_free.id) owed ON owed.day = o.day;
  IF v_missing <> 0 THEN
    RETURN NULL;
  END IF;

  WITH line_findings AS (
    SELECT f.line_ids->>0 AS line_id, f.disputable_amount AS amount, v_free.line_ids @> f.line_ids AS shared
    FROM "Finding" f
    WHERE f.id = ANY (p_findings)
      AND (f.rule = 'R5' OR (f.rule = 'R4' AND NOT f.evidence @> '[{"field": "total_due"}]'::jsonb))
  ),
  other_lines AS (
    SELECT LEAST(sum(x.amount), max(l.amount)) AS amount
    FROM line_findings x
    JOIN "ChargeLine" l ON l.customer_id = p_customer AND l.invoice_id = p_invoice AND l.retired = false AND l.line_id = x.line_id
    WHERE NOT x.shared
    GROUP BY x.line_id
  )
  SELECT COALESCE((SELECT sum(amount) FROM line_findings WHERE shared), 0),
         COALESCE((SELECT sum(amount) FROM other_lines), 0)
  INTO v_alone, v_other;
  SELECT COALESCE(sum(f.disputable_amount), 0) INTO v_mismatch FROM "Finding" f
  WHERE f.id = ANY (p_findings) AND f.rule = 'R4' AND f.evidence @> '[{"field": "total_due"}]'::jsonb;
  SELECT sum(l.amount) INTO v_lines FROM "ChargeLine" l
  WHERE l.customer_id = p_customer AND l.invoice_id = p_invoice AND l.retired = false
    AND l.line_id IN (SELECT jsonb_array_elements_text(v_free.line_ids));
  IF v_lines IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN LEAST(LEAST(GREATEST(v_free.disputable_amount + v_left, v_alone), v_lines) + v_other + v_mismatch, p_printed);
END;
$$;

-- Only the limits on the requested amount change, for an email with both an R3 and an R5 finding.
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
  v_both boolean;
  v_exact numeric;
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

  -- The ceilings: the run's own figure for this invoice and the valid printed total.
  v_run_figure := CASE WHEN (p_basis->'run'->>'disputable') ~ '^[0-9]+\.[0-9]{2}$' THEN (p_basis->'run'->>'disputable')::numeric END;
  -- The printed total is read only from ElementValue.value, the canonical amount the review layer stores
  -- (parseMoney(...).toFixed(2), checked by element_value_clean on every review write). The printed text
  -- ("$1,175.00", "USD 1,175", "1175") is never parsed here: SQL has no second money parser. A present total
  -- with no canonical value gives no printed total, so no amount is established (no valid printed
  -- total, no money). portal_overview reads the total the same way.
  SELECT e.value INTO v_total_text FROM "ElementValue" e
  WHERE e.customer_id = (p_basis->>'customer_id')::uuid
    AND e.invoice_id = (p_basis->'invoice'->>'id')::uuid AND e.element_key = 'total_due' AND e.state = 'present'
    AND e.value ~ '^[0-9]{1,10}\.[0-9]{2}$';
  IF v_total_text IS NOT NULL THEN
    v_printed := v_total_text::numeric;
  END IF;
  -- With an R3 and an R5 finding together, the amount is worked out here from their day records and must match
  -- to the cent: it can be less than the findings added up (a shared day) or more (a contract price above the
  -- billed price on an overlapping day). Otherwise the findings added up are the most counted() can return.
  -- R1, R2 and manual findings never add requested dollars.
  v_both := EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' = 'R3')
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_findings) f WHERE f->>'rule' = 'R5');
  IF v_both THEN
    v_exact := dispute_counted_amount((p_basis->>'customer_id')::uuid, (p_basis->'invoice'->>'id')::uuid, v_printed, ARRAY(
      SELECT (f->>'finding_id')::uuid FROM jsonb_array_elements(p_findings) f
    ));
  END IF;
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
    IF v_both AND v_requested IS DISTINCT FROM v_exact THEN
      RAISE EXCEPTION 'The requested amount is not what the days in these findings add up to.';
    END IF;
    IF v_counted_unknown OR (NOT v_both AND v_requested > v_counted_sum) THEN
      RAISE EXCEPTION 'The requested amount is above the findings that carry an amount.';
    END IF;
  ELSIF v_amount_state = 'not_established' THEN
    IF v_requested IS NOT NULL THEN
      RAISE EXCEPTION 'An amount that is not established is left empty.';
    END IF;
    IF (v_mixed AND v_reason <> 'currency_mismatch')
       OR (NOT v_mixed AND v_manual AND v_reason <> 'manual_finding_not_combined')
       OR (NOT v_mixed AND NOT v_manual AND NOT v_counted AND v_reason <> 'whole_invoice_only')
       OR (NOT v_mixed AND NOT v_manual AND v_counted AND (v_reason IN (
             'printed_total_not_valid', 'calculated_amount_zero', 'calculated_amount_unknown')) IS NOT TRUE) THEN
      RAISE EXCEPTION 'That reason does not match these findings.';
    END IF;
    -- R3, R4 and R5 findings with no requested dollars. Asking for no dollars never
    -- asks for too much; the reason has to be true to what the database can see.
    --   printed_total_not_valid    the invoice has no valid printed total. It is the only reason allowed then,
    --                              and never allowed when the printed total is valid.
    --   calculated_amount_zero     counted() came to 0.00: findings of 0.00, or lines with no valid printed
    --                              amount. Needs the run's own figure for the invoice.
    --   calculated_amount_unknown  the amount could not be calculated, for example no run figure. Refused when the
    --                              days of an R3 and an R5 finding do give an amount.
    IF NOT v_mixed AND NOT v_manual AND v_counted THEN
      IF (v_printed IS NULL) IS DISTINCT FROM (v_reason = 'printed_total_not_valid') THEN
        RAISE EXCEPTION 'That reason does not match the printed total.';
      END IF;
      IF v_reason = 'calculated_amount_zero' AND v_run_figure IS NULL THEN
        RAISE EXCEPTION 'An amount with no figure from the checks is unknown, not zero.';
      END IF;
      IF v_both AND v_reason = 'calculated_amount_zero' AND v_exact IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'The days in these findings do not add up to zero.';
      END IF;
      IF v_both AND v_reason = 'calculated_amount_unknown' AND v_run_figure IS NOT NULL AND v_exact > 0 THEN
        RAISE EXCEPTION 'The days in these findings add up to an amount, so it is not unknown.';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'The amount state is not known.';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. The policy gates. New work needs money-v2.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_fresh_rules_run(
  p_customer uuid,
  p_run uuid,
  p_sentence text,
  p_finding_status uuid
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_latest uuid;
  v_records jsonb;
  v_ids uuid[];
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  SELECT id, page_records INTO v_latest, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF p_run IS NOT NULL AND v_latest IS DISTINCT FROM p_run THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  SELECT COALESCE(array_agg(id ORDER BY id), ARRAY[]::uuid[]) INTO v_ids
  FROM (
    SELECT i.id
    FROM "Invoice" i
    WHERE i.customer_id = p_customer AND invoice_is_approved(p_customer, i.id)
    UNION
    SELECT value::uuid
    FROM jsonb_array_elements_text(COALESCE(v_records->'invoice_ids', '[]'::jsonb)) AS value
  ) locked;
  PERFORM 1 FROM "Invoice" WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  IF NOT rules_run_is_fresh(p_customer, v_latest) THEN
    RAISE EXCEPTION '%', p_sentence;
  END IF;
  IF v_records->>'money_policy' IS DISTINCT FROM 'money-v2' THEN
    RAISE EXCEPTION 'Run the checks again before authorizing an amount.';
  END IF;
  IF p_finding_status IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Finding"
    WHERE customer_id = p_customer AND processing_run_id = v_latest AND finding_status_id = p_finding_status
  ) THEN
    RAISE EXCEPTION 'That finding is not in the latest checks.';
  END IF;
  RETURN v_latest;
END;
$$;

CREATE OR REPLACE FUNCTION authorization_state(p_customer uuid, p_status uuid, p_convention text) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_claim jsonb;
  v_convention text;
  v_run uuid;
  v_records jsonb;
  v_finding uuid;
BEGIN
  SELECT authorized_claim, authorized_convention INTO v_claim, v_convention
  FROM "FindingStatus"
  WHERE id = p_status AND customer_id = p_customer;
  IF v_claim IS NULL THEN
    RETURN 'none';
  END IF;
  SELECT id, page_records INTO v_run, v_records
  FROM "ProcessingRun"
  WHERE customer_id = p_customer AND kind = 'rules' AND finished_at IS NOT NULL
  ORDER BY finished_at DESC, id DESC
  LIMIT 1;
  IF v_run IS NULL
     OR COALESCE(v_records->>'failed', 'false') = 'true'
     OR v_records->>'money_policy' IS DISTINCT FROM 'money-v2'
     OR rules_run_is_fresh(p_customer, v_run) IS NOT TRUE THEN
    RETURN 'waiting';
  END IF;
  SELECT id INTO v_finding
  FROM "Finding"
  WHERE customer_id = p_customer AND processing_run_id = v_run
    AND finding_status_id = p_status AND convention = p_convention
  ORDER BY id
  LIMIT 1;
  IF v_finding IS NULL THEN
    RETURN 'not_found';
  END IF;
  IF v_convention IS DISTINCT FROM p_convention OR finding_claim(v_finding) IS DISTINCT FROM v_claim THEN
    RETURN 'changed';
  END IF;
  RETURN 'current';
END;
$$;

-- What the portal already shows stays: a published run and an issued report under either policy.
CREATE OR REPLACE FUNCTION portal_run_published(p_customer uuid, p_run uuid) RETURNS boolean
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
      AND (r.page_records->>'money_policy' IN ('money-v1', 'money-v2')) IS TRUE
      AND EXISTS (
        SELECT 1 FROM "AuditEvent" e
        WHERE e.customer_id = r.customer_id
          AND e.action = 'results_published'
          AND e.payload->>'processing_run_id' = r.id::text
      )
  );
$fn$;

CREATE OR REPLACE FUNCTION portal_report_rows()
RETURNS TABLE (
  report_number text,
  issued_on date,
  total_amount numeric,
  currency text,
  storage_key text,
  csv_key text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN QUERY
  SELECT re.report_number::text,
         (re.created_at AT TIME ZONE 'America/New_York')::date,
         (total.item->>'amount')::numeric,
         (total.item->>'currency')::text,
         files.pdf_key,
         files.csv_key
  FROM "ReportExport" re
  CROSS JOIN LATERAL (
    SELECT report_export_file(re.id, 'pdf') AS pdf_key, report_export_file(re.id, 'csv') AS csv_key
  ) files
  JOIN "ProcessingRun" named
    ON named.id = re.processing_run_id
   AND named.customer_id = re.customer_id
  JOIN "ProcessingRun" rules
    ON rules.customer_id = re.customer_id
   AND rules.kind = 'rules'
   AND rules.id::text = CASE named.kind
                          WHEN 'rules' THEN named.id::text
                          WHEN 'report' THEN named.page_records->>'rules_run_id'
                        END
  JOIN LATERAL (
    SELECT item
    FROM jsonb_array_elements(COALESCE(rules.page_records->'total_disputable'->re.convention, '[]'::jsonb)) AS item
    WHERE item->>'amount' ~ '^[0-9]+(\.[0-9]+)?$'
      AND item->>'currency' ~ '^[A-Z]{3}$'
    ORDER BY item->>'currency'
    LIMIT 1
  ) AS total ON true
  WHERE rules.finished_at IS NOT NULL
    AND jsonb_typeof(rules.page_records) = 'object'
    AND (rules.page_records->>'failed' IS DISTINCT FROM 'true') IS TRUE
    AND (rules.page_records->>'money_policy' IN ('money-v1', 'money-v2')) IS TRUE
    AND (files.pdf_key LIKE 'reports/%') IS TRUE
    AND (files.csv_key LIKE 'reports/%') IS TRUE
    AND portal_run_counts_money(re.customer_id, rules.id) IS TRUE
    AND EXISTS (
      SELECT 1 FROM "AuditEvent" e
      WHERE e.customer_id = rules.customer_id
        AND e.action = 'results_published'
        AND e.payload->>'processing_run_id' = rules.id::text
    )
  ORDER BY re.report_number;
END
$fn$;

-- The finding a sent email was written from: the one in the draft version of the package that went out, never the
-- one a customer authorized under earlier checks. Null for a dispute sent before the app wrote the emails.
CREATE FUNCTION portal_sent_draft_finding(p_customer uuid, p_status uuid, p_submission uuid) RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT d.finding_id
  FROM "DisputeSendAttempt" a
  JOIN "DisputePackage" p ON p.id = a.package_id AND p.customer_id = a.customer_id
  JOIN "DisputeDraftFinding" d ON d.version_id = p.draft_version_id AND d.customer_id = a.customer_id AND d.finding_status_id = p_status
  WHERE a.customer_id = p_customer AND a.submission_id = p_submission AND a.state <> 'failed'
  ORDER BY a.state = 'submitted' DESC, a.started_at DESC, a.id DESC
  LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION portal_sent_draft_finding(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_sent_draft_finding(uuid, uuid, uuid) TO dd_portal_reader;

-- Whether one invoice of a run is held, for the portal: the same check as staff and disputes, without the reasons.
CREATE FUNCTION portal_run_invoice_held(p_customer uuid, p_run uuid, p_convention text, p_invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT (dispute_amount_hold(p_customer, p_invoice, portal_run_item(r.page_records, p_convention, p_invoice),
                              run_counted_findings(p_customer, r.id, p_convention, p_invoice)) = '[]'::jsonb) IS NOT TRUE
  FROM "ProcessingRun" r
  WHERE r.id = p_run AND r.customer_id = p_customer
$fn$;
REVOKE ALL ON FUNCTION portal_run_invoice_held(uuid, uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_run_invoice_held(uuid, uuid, text, uuid) TO dd_portal_reader;

-- Two changes: a sent finding is the one in the email's own draft, and an approved one that is not sent is the
-- matching finding of the published checks. Containers, the Overview and the invoice page all read this.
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
  v_latest boolean;
  v_state text;
  v_found uuid;
  v_net numeric;
  v_any boolean;
BEGIN
  SELECT p.id, p.page_records INTO v_run FROM portal_published_run(p_customer) p;
  IF v_run.id IS NOT NULL THEN
    v_convention := portal_chosen_convention(v_run.page_records);
  END IF;
  -- authorization_state judges an approval on the latest finished checks. Its amount is shown only when those are
  -- the published ones, under the money policy in use: otherwise the portal would show an amount from older checks.
  v_latest := (v_run.page_records->>'money_policy' = 'money-v2' AND v_run.id = (
    SELECT r.id FROM "ProcessingRun" r
    WHERE r.customer_id = p_customer AND r.kind = 'rules' AND r.finished_at IS NOT NULL
    ORDER BY r.finished_at DESC, r.id DESC
    LIMIT 1
  )) IS TRUE;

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
    SELECT fs.id, fs.authorization_id, fs.submission_id INTO v_send
    FROM "FindingSubmission" fs
    WHERE fs.customer_id = p_customer AND fs.finding_status_id = v_status.id
    ORDER BY fs.sent_at DESC, fs.id DESC
    LIMIT 1;

    IF v_status.status IN ('accepted', 'rejected', 'realized') THEN
      -- The send the carrier's reply answers.
      SELECT a.authorized_finding_id, a.authorized_amount, a.authorized_currency, fs.submission_id INTO v_auth
      FROM "FindingSubmission" fs
      JOIN "FindingAuthorization" a
        ON a.id = fs.authorization_id AND a.customer_id = fs.customer_id AND a.finding_status_id = fs.finding_status_id
      WHERE fs.id = v_status.reply_submission_id
        AND fs.customer_id = p_customer
        AND fs.finding_status_id = v_status.id;
      IF v_auth.authorized_finding_id IS NOT NULL THEN
        finding_id := COALESCE(portal_sent_draft_finding(p_customer, v_status.id, v_auth.submission_id), v_auth.authorized_finding_id);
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
        finding_id := COALESCE(portal_sent_draft_finding(p_customer, v_status.id, v_send.submission_id), v_auth.authorized_finding_id);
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
        -- The same finding in the published checks when its claim is the same: that is what an email would be
        -- written from, with that run's money policy and day records.
        finding_id := COALESCE((
          SELECT f.id FROM "Finding" f
          WHERE f.customer_id = p_customer AND f.processing_run_id = v_run.id AND f.finding_status_id = v_status.id
            AND v_convention = v_auth.authorized_convention AND f.convention = v_convention
            AND finding_claim(f.id) = finding_claim(v_auth.authorized_finding_id)
            AND portal_finding_counts(p_customer, f.id)
          ORDER BY f.id
          LIMIT 1
        ), v_auth.authorized_finding_id);
        label := 'Approved';
        step := 2;
        currency := v_auth.authorized_currency;
        v_state := authorization_state(p_customer, v_status.id, v_status.approved_convention);
        IF v_state IN ('current', 'waiting') AND NOT v_latest THEN
          amount_note := 'to_be_confirmed';
        ELSIF (v_state = 'current') IS NOT TRUE THEN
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

-- The Overview's inputs gain the run's money policy, the day records, the lines' days and rates, and whether an
-- unsent invoice is held, so the portal counts each finding under the policy it was found with.
CREATE OR REPLACE FUNCTION portal_overview(p_sub text)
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
  held AS (
    SELECT x.invoice_id, x.run_id, x.convention, portal_run_invoice_held(v_customer, x.run_id, x.convention, x.invoice_id) AS held
    FROM (
      SELECT DISTINCT s.invoice_id, f.processing_run_id AS run_id, f.convention
      FROM staged s JOIN "Finding" f ON f.id = s.finding_id AND f.customer_id = v_customer
      WHERE s.bucket = 'validated'
    ) x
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
             'money_policy', r.page_records->>'money_policy',
             'day_amounts', f.day_amounts,
             -- The same hold staff and the dispute email see. A sent email keeps the amount it asked for.
             'held', s.bucket = 'validated' AND (r.page_records->>'money_policy' = 'money-v1') IS NOT TRUE
               AND held.held IS NOT FALSE,
             'currency', s.currency,
             'recovered', s.recovered
           ) AS item
    FROM staged s
    JOIN "Finding" f ON f.id = s.finding_id AND f.customer_id = v_customer AND f.invoice_id = s.invoice_id
    JOIN "ProcessingRun" r ON r.id = f.processing_run_id AND r.customer_id = v_customer
    LEFT JOIN published ON true
    LEFT JOIN held ON held.invoice_id = s.invoice_id AND held.run_id = f.processing_run_id AND held.convention = f.convention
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
           SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', l.line_id, 'charged_from', to_char(l.charged_from, 'YYYY-MM-DD'), 'charged_to', to_char(l.charged_to, 'YYYY-MM-DD'),
             'rate', money_text(l.rate), 'amount', money_text(l.amount)
           ) ORDER BY l.line_id), '[]'::jsonb)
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

REVOKE ALL ON FUNCTION finding_day_rows(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_days_add_up(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION run_counted_findings(uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_amount_hold(uuid, uuid, jsonb, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION dispute_counted_amount(uuid, uuid, numeric, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION run_amount_holds(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION run_amount_holds(uuid, uuid) TO dd_app;
