-- Portal reports are found by the rules run they were built from.
-- The worker stores that rules run id on ReportExport.processing_run_id.
-- A report run that names its rules run in page_records.rules_run_id is still accepted,
-- the same two cases report_export_guard accepts.
-- A report shows only when that rules run finished, did not fail, recorded money-v1,
-- and staff published it. The customer filter is unchanged (row level security).
GRANT CREATE ON SCHEMA public TO dd_portal_reader;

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
         re.pdf_key::text,
         re.csv_key::text
  FROM "ReportExport" re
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
    AND (rules.page_records->>'money_policy' = 'money-v1') IS TRUE
    AND EXISTS (
      SELECT 1 FROM "AuditEvent" e
      WHERE e.customer_id = rules.customer_id
        AND e.action = 'results_published'
        AND e.payload->>'processing_run_id' = rules.id::text
    )
  ORDER BY re.report_number;
END
$fn$;

ALTER FUNCTION portal_report_rows() OWNER TO dd_portal_reader;
REVOKE CREATE ON SCHEMA public FROM dd_portal_reader;
