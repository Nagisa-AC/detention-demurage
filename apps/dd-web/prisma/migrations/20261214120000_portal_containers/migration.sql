-- Portal Containers (P03 list, P04 record): the reviewed lines, dates and findings behind them.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so the portal deploys. Wait for the deploy.
-- The worker and the staff app do not change.
-- In the window, the old portal build never calls these functions, and nothing it calls changes.
-- A new portal build that runs before this migration shows an error on the Containers pages only.
--
-- What is added (read only; nothing here writes):
-- * portal_container_lines(sub): the active charge lines of invoices that are approved at their current
--   review revision, never a replaced original or a set-aside invoice. The container is the reviewed line
--   value; the portal server keeps only lines whose number parses. Nothing else places an invoice on a
--   container: no trip matching, no unapproved value, no snapshot.
-- * portal_container_facts(sub): reviewed, present invoice-level values of those same invoices: B/L,
--   port of discharge, and five dates.
-- * portal_container_findings(sub): every finding portal_finding_view shows, with its title and status.
--   line_ids come back only while the invoice is approved at the very revision the finding's own run
--   recorded, so a past finding is never attached to a line that was edited since.
-- Money stays where it was: portal_overview's inputs and money-v1's counted() on the portal server, and
-- ledger recovery through portal_finding_view. Nothing here adds amounts up.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dd_portal_reader') THEN
    RAISE EXCEPTION 'dd_portal_reader does not exist. Run prisma/create-portal-role.sql as the migration owner, then migrate.';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;

-- An invoice whose current reviewed values the portal may show on a container.
CREATE FUNCTION portal_container_invoice_ok(p_customer uuid, p_invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT (
    invoice_is_approved(p_customer, p_invoice) IS TRUE
    AND invoice_replaced(p_invoice) IS FALSE
    AND invoice_set_aside_id(p_invoice) IS NULL
  ) IS TRUE
$fn$;

CREATE FUNCTION portal_container_lines(p_sub text)
RETURNS TABLE (
  invoice_id uuid,
  line_id text,
  container text,
  charge text,
  charged_from date,
  charged_to date,
  amount numeric,
  currency text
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
  SELECT l.invoice_id, l.line_id, l.container, l.charge, l.charged_from::date, l.charged_to::date, l.amount, l.currency::text
  FROM "Invoice" i
  JOIN "ChargeLine" l ON l.invoice_id = i.id AND l.customer_id = v_customer AND l.retired = false
  WHERE i.customer_id = v_customer
    AND portal_container_invoice_ok(v_customer, i.id)
  ORDER BY l.invoice_id, l.line_id;
END
$fn$;

CREATE FUNCTION portal_container_facts(p_sub text)
RETURNS TABLE (invoice_id uuid, fact text, value text)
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
  SELECT e.invoice_id, e.element_key::text,
         CASE
           WHEN e.element_key IN ('bl_number', 'port_of_discharge') THEN left(btrim(COALESCE(NULLIF(e.value, ''), e.text)), 80)
           ELSE e.value
         END
  FROM "Invoice" i
  JOIN "ElementValue" e ON e.invoice_id = i.id AND e.customer_id = v_customer
  WHERE i.customer_id = v_customer
    AND portal_container_invoice_ok(v_customer, i.id)
    AND e.state = 'present'
    AND (
      (e.element_key IN ('bl_number', 'port_of_discharge') AND btrim(COALESCE(NULLIF(e.value, ''), e.text, '')) <> '')
      OR (
        e.element_key IN ('invoice_date', 'free_time_start', 'free_time_end', 'container_availability_date', 'earliest_return_date')
        AND e.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      )
    )
  ORDER BY e.invoice_id, e.element_key;
END
$fn$;

CREATE FUNCTION portal_container_findings(p_sub text)
RETURNS TABLE (
  invoice_id uuid,
  finding_status_id uuid,
  title text,
  rule text,
  rule_version integer,
  reason text,
  status text,
  amount numeric,
  amount_note text,
  currency text,
  recovered jsonb,
  line_ids jsonb,
  invoice_wide boolean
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
  SELECT v.invoice_id,
         v.finding_status_id,
         portal_rule_title(f.rule),
         f.rule::text,
         f.rule_version,
         regexp_replace(f.explain, '\mR[1-5]\M', '', 'g')::text,
         v.label,
         v.amount,
         v.amount_note,
         v.currency,
         v.recovered,
         CASE
           WHEN portal_container_invoice_ok(v_customer, v.invoice_id)
             AND (r.page_records->'invoice_revisions'->>v.invoice_id::text) = i.review_revision::text
             AND jsonb_typeof(f.line_ids) = 'array'
           THEN f.line_ids
         END,
         (
           f.rule IN ('R1', 'R2')
           OR jsonb_typeof(f.line_ids) IS DISTINCT FROM 'array'
           OR jsonb_array_length(f.line_ids) = 0
           OR EXISTS (
             SELECT 1
             FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f.evidence) = 'array' THEN f.evidence ELSE '[]'::jsonb END) AS item
             WHERE item->>'field' = 'total_due'
           )
         ) IS TRUE
  FROM portal_finding_view(v_customer) v
  JOIN "Finding" f ON f.id = v.finding_id AND f.customer_id = v_customer AND f.invoice_id = v.invoice_id
  JOIN "ProcessingRun" r ON r.id = f.processing_run_id AND r.customer_id = v_customer
  JOIN "Invoice" i ON i.id = v.invoice_id AND i.customer_id = v_customer
  ORDER BY v.invoice_id, v.step DESC, f.rule, v.finding_status_id;
END
$fn$;

ALTER FUNCTION portal_container_invoice_ok(uuid, uuid) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_container_lines(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_container_facts(text) OWNER TO dd_portal_reader;
ALTER FUNCTION portal_container_findings(text) OWNER TO dd_portal_reader;

REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

REVOKE ALL ON FUNCTION portal_container_invoice_ok(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_container_lines(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_container_facts(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION portal_container_findings(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portal_container_lines(text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_container_facts(text) TO dd_portal;
GRANT EXECUTE ON FUNCTION portal_container_findings(text) TO dd_portal;
