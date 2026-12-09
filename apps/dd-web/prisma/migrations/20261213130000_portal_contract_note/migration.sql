-- Portal: say when a Checked invoice is Checked only because there is no contract for its free-time check.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so the portal deploys.
-- The worker and the staff app do not change. The migration only adds one function, so the old portal build
-- keeps working in the window. A new portal build that runs before this migration gets an error page, so
-- apply first.
--
-- portal_invoices_needing_contract(sub, invoice?) lists the customer's invoices whose portal status is
-- Checked and which would be No issues found except for R3 notes that say no contract covers the free time:
-- every rule note the published run recorded for the invoice is an R3 needs_info note whose reason is
-- "no contract for this biller" or "no contract version covers this free-time period" (dd-core
-- CONTRACT_MISSING.noContract and .uncovered; a test keeps them in step). Every other No issues found
-- condition is the one portal_invoice_view uses. Nothing here changes a status, a stage, or when
-- No issues found shows.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dd_portal_reader') THEN
    RAISE EXCEPTION 'dd_portal_reader does not exist. Run prisma/create-portal-role.sql as the migration owner, then migrate.';
  END IF;
END
$$;

GRANT CREATE ON SCHEMA public TO dd_portal_reader;

CREATE FUNCTION portal_invoices_needing_contract(p_sub text, p_invoice uuid DEFAULT NULL)
RETURNS TABLE (invoice_id uuid)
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
  WITH run AS (
    SELECT p.id, p.page_records, portal_chosen_convention(p.page_records) AS convention
    FROM portal_published_run(v_customer) p
  ),
  checked AS (
    SELECT v.invoice_id
    FROM portal_invoice_view(v_customer) v
    WHERE v.status = 'Checked'
      AND (p_invoice IS NULL OR v.invoice_id = p_invoice)
  ),
  notes AS (
    SELECT c.invoice_id, note.kind, note.body
    FROM checked c
    CROSS JOIN run
    CROSS JOIN LATERAL (
      SELECT 'needs_info'::text AS kind, n AS body
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(run.page_records->'needs_info'->run.convention) = 'array'
             THEN run.page_records->'needs_info'->run.convention ELSE '[]'::jsonb END
      ) AS n
      UNION ALL
      SELECT 'not_evaluable'::text, n
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(run.page_records->'not_evaluable'->run.convention) = 'array'
             THEN run.page_records->'not_evaluable'->run.convention ELSE '[]'::jsonb END
      ) AS n
    ) note
    WHERE note.body->>'invoice_db_id' = c.invoice_id::text
  )
  SELECT c.invoice_id
  FROM checked c
  CROSS JOIN run
  WHERE EXISTS (SELECT 1 FROM notes n WHERE n.invoice_id = c.invoice_id)
    AND NOT EXISTS (
      SELECT 1 FROM notes n
      WHERE n.invoice_id = c.invoice_id
        AND (
          n.kind <> 'needs_info'
          OR (n.body->>'rule' = 'R3') IS NOT TRUE
          OR (n.body->>'missing' IN ('no contract for this biller', 'no contract version covers this free-time period')) IS NOT TRUE
        )
    )
    -- The rest of portal_invoice_view's No issues found conditions, unchanged.
    AND invoice_is_approved(v_customer, c.invoice_id) IS TRUE
    AND invoice_replaced(c.invoice_id) IS FALSE
    AND invoice_set_aside_id(c.invoice_id) IS NULL
    AND portal_run_item(run.page_records, run.convention, c.invoice_id) IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM "Finding" f
      WHERE f.customer_id = v_customer AND f.invoice_id = c.invoice_id
        AND f.processing_run_id = run.id AND f.convention = run.convention
    )
    AND NOT EXISTS (SELECT 1 FROM "FindingStatus" s WHERE s.customer_id = v_customer AND s.invoice_id = c.invoice_id)
    AND NOT EXISTS (
      SELECT 1 FROM "InvoiceReissue" l
      WHERE l.customer_id = v_customer
        AND l.original_invoice_id = c.invoice_id
        AND l.supersedes_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM "InvoiceReissue" u WHERE u.supersedes_id = l.id)
    )
  ORDER BY c.invoice_id;
END
$fn$;

ALTER FUNCTION portal_invoices_needing_contract(text, uuid) OWNER TO dd_portal_reader;

REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;

REVOKE ALL ON FUNCTION portal_invoices_needing_contract(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_invoices_needing_contract(text, uuid) TO dd_portal;
