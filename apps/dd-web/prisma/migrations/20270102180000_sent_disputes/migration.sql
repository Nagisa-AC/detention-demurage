-- Sent disputes (docs/d3-dispute-sending.md 0b): one list of every dispute a send of which started, so staff can find
-- it when the carrier answers. Read only: one function, no table, no index, nothing redefined.
--
-- Rollout (owner): apply this migration, then merge. No worker change, no Terraform. The old app never calls the
-- function. The new app needs it on /disputes and on a customer's Dispute drafts page.

-- One row per dispute (communication) with a send that SES did not refuse, newest first send first, at most 50 rows.
-- 'total' counts every match, so the page can say when it shows only some.
--   p_customer: that customer's disputes only, or null for every customer.
--   p_search: matched as plain text (position, so % and _ mean themselves), ignoring case and surrounding spaces,
--     against the reference, the invoice number, the customer, the carrier and the recipient. "Tidemark ref:" in front
--     is dropped. Null or blank matches everything.
--   reference and recipient: the first started send's. A resend copies both from it (3.7), so a dispute has one of each.
--   status: withdrawn, then bounced (a bounce staff have not marked handled), then what the sends came to: sent, sending
--     or uncertain. A dispute confirmed from the reference alone is sent, although neither send is known to be the one.
--   latest: the newest email recorded as coming back, whatever its kind.
-- No index: the list reads every send by design, and each row's lookups use indexes that exist (packages by
-- communication, submissions and correspondence by customer).
CREATE FUNCTION staff_sent_disputes(p_customer uuid, p_search text, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_blank text := E' \t\r\n\u00a0';
  v_search text;
BEGIN
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'The sent disputes need a moment.';
  END IF;
  v_search := lower(btrim(regexp_replace(btrim(COALESCE(p_search, ''), v_blank), '^tidemark\s+ref\s*:', '', 'i'), v_blank));
  RETURN (
    WITH started AS (
      SELECT DISTINCT ON (a.communication_id)
             a.communication_id, a.customer_id, a.invoice_id, a.recipient_email, a.started_at, p.reference
      FROM "DisputeSendAttempt" a
      JOIN "DisputePackage" p ON p.id = a.package_id
      WHERE a.state <> 'failed' AND (p_customer IS NULL OR a.customer_id = p_customer)
      ORDER BY a.communication_id, a.started_at, a.id
    ), matched AS (
      SELECT s.*, cu.display_name AS customer, i.invoice_number, i.billing_party AS carrier
      FROM started s
      JOIN "Customer" cu ON cu.id = s.customer_id AND cu.kind = 'customer'
      JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = s.customer_id
      WHERE v_search = '' OR EXISTS (
        SELECT 1 FROM unnest(ARRAY[s.reference, i.invoice_number, cu.display_name, i.billing_party, s.recipient_email]) t(value)
        WHERE position(v_search IN lower(t.value)) > 0
      )
    ), shown AS (
      SELECT * FROM matched ORDER BY started_at DESC, communication_id LIMIT 50
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM matched),
      'rows', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', s.communication_id, 'customer_id', s.customer_id, 'customer', s.customer, 'invoice_id', s.invoice_id,
          'invoice_number', s.invoice_number, 'carrier', s.carrier, 'reference', s.reference,
          'recipient_email', s.recipient_email, 'sent_on', (s.started_at AT TIME ZONE 'America/New_York')::date,
          'status', CASE
            WHEN dispute_withdrawn(s.communication_id) THEN 'withdrawn'
            WHEN EXISTS (
              SELECT 1 FROM "DisputeCorrespondence" b
              WHERE b.customer_id = s.customer_id AND b.communication_id = s.communication_id AND b.kind = 'bounce'
                AND NOT EXISTS (SELECT 1 FROM "DisputeBounceResolution" r WHERE r.correspondence_id = b.id AND r.kind = 'dispute_handled')
            ) THEN 'bounced'
            WHEN x.written THEN 'sent'
            ELSE x.word END,
          'latest', (
            SELECT jsonb_build_object('kind', c.kind, 'received_on', c.received_on)
            FROM "DisputeCorrespondence" c
            WHERE c.customer_id = s.customer_id AND c.communication_id = s.communication_id
            ORDER BY c.received_on DESC, c.recorded_at DESC, c.id DESC LIMIT 1
          )
        ) ORDER BY s.started_at DESC, s.communication_id)
        FROM shown s
        CROSS JOIN LATERAL (
          SELECT dispute_send_word(array_agg(dispute_attempt_effective_state(a.state, a.started_at, p_at))) AS word,
                 bool_or(dispute_submission_written(a.customer_id, a.submission_id)) AS written
          FROM "DisputeSendAttempt" a
          WHERE a.customer_id = s.customer_id AND a.communication_id = s.communication_id AND a.state <> 'failed'
        ) x
      ), '[]'::jsonb)
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION staff_sent_disputes(uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION staff_sent_disputes(uuid, text, timestamptz) TO dd_app;
