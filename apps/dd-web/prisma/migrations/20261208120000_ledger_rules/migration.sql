-- Workstream 2: money received on a finding. Refunds, credits, prepayment reductions,
-- and their reversals are written only by two controlled functions. dd_app loses INSERT
-- on "LedgerEntry", so every ledger rule below holds for any dd_app caller, not only the
-- staff app's TypeScript.
--
-- Rollout, by hand:
-- 1. Apply this migration.
-- 2. Merge, so the web app deploys.
-- The worker does not change and never reads or writes "LedgerEntry".
-- In the window, the old web build has no page, action, or command that writes a ledger
-- entry, so losing INSERT breaks nothing it does. Its readers do not read the ledger.

-- ---------------------------------------------------------------------------
-- Who recorded an entry (Cognito sub, next to the name), and why a reversal was made.
-- ---------------------------------------------------------------------------

ALTER TABLE "LedgerEntry" ADD COLUMN "recorded_by_sub" TEXT;
ALTER TABLE "LedgerEntry" ADD COLUMN "reason" TEXT;

-- New reversals need a reason. NOT VALID: a reversal written before this migration has none.
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_reversal_reason_check"
  CHECK (kind <> 'reversed' OR length(btrim(reason)) > 0) NOT VALID;

CREATE INDEX "LedgerEntry_reverses_entry_id_idx" ON "LedgerEntry"("reverses_entry_id");

-- ---------------------------------------------------------------------------
-- Record money received on an accepted or realized finding.
-- The first entry moves accepted to realized, with its history row.
-- ---------------------------------------------------------------------------

CREATE FUNCTION record_ledger_entry(
  p_customer uuid,
  p_status uuid,
  p_kind text,
  p_amount numeric,
  p_currency text,
  p_proof_ref text,
  p_recorder_sub text,
  p_recorder_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_row "FindingStatus"%ROWTYPE;
  v_net numeric;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_recorder_sub, p_recorder_name);
  IF p_kind IS NULL OR p_kind NOT IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed') THEN
    RAISE EXCEPTION 'Choose a refund, a credit, or a prepayment reduction.';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Enter an amount greater than zero, for example 125.00.';
  END IF;
  IF p_proof_ref IS NULL OR char_length(btrim(p_proof_ref)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'A qualifying entry needs a proof reference.';
  END IF;
  -- Lock order is customer, invoice, finding status, the same as every finding step.
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  SELECT * INTO v_row FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  IF v_row.status IS NULL OR v_row.status NOT IN ('accepted', 'realized') THEN
    RAISE EXCEPTION 'A finding cannot go from % to realized.', v_row.status;
  END IF;
  IF v_row.agreed_amount IS NULL OR v_row.agreed_currency IS NULL THEN
    RAISE EXCEPTION 'A finding cannot go from % to realized.', v_row.status;
  END IF;
  IF (p_currency = v_row.agreed_currency) IS NOT TRUE THEN
    RAISE EXCEPTION 'The entry currency does not match the agreement.';
  END IF;
  IF (p_amount > v_row.agreed_amount) IS NOT FALSE THEN
    RAISE EXCEPTION 'A qualifying entry cannot exceed the agreed amount.';
  END IF;
  v_net := finding_realized_net(p_customer, p_status);
  IF (GREATEST(v_net, 0) + p_amount > v_row.agreed_amount) IS NOT FALSE THEN
    RAISE EXCEPTION 'Recorded entries would pass the agreed amount.';
  END IF;
  INSERT INTO "LedgerEntry" (
    customer_id, finding_status_id, amount, currency, kind, recorded_by, recorded_by_sub, proof_ref
  ) VALUES (
    p_customer, p_status, p_amount, v_row.agreed_currency, p_kind, btrim(p_recorder_name), btrim(p_recorder_sub), btrim(p_proof_ref)
  ) RETURNING id INTO v_id;
  IF v_row.status = 'accepted' THEN
    UPDATE "FindingStatus" SET status = 'realized' WHERE id = p_status AND customer_id = p_customer;
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (
      p_customer,
      btrim(p_recorder_name),
      'finding_status',
      jsonb_build_object(
        'finding_status_id', p_status::text,
        'invoice_id', v_invoice::text,
        'from', 'accepted',
        'to', 'realized',
        'ledger_entry_id', v_id::text
      )
    );
  END IF;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Reverse part or all of one qualifying entry on the same finding, with a reason.
-- Nothing is edited or deleted. The finding stays realized.
-- ---------------------------------------------------------------------------

CREATE FUNCTION reverse_ledger_entry(
  p_customer uuid,
  p_status uuid,
  p_entry uuid,
  p_amount numeric,
  p_reason text,
  p_recorder_sub text,
  p_recorder_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invoice uuid;
  v_target "LedgerEntry"%ROWTYPE;
  v_reversed numeric;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_recorder_sub, p_recorder_name);
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'Enter an amount greater than zero, for example 125.00.';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'A reversal needs a reason.';
  END IF;
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  SELECT invoice_id INTO v_invoice FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That finding status was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" WHERE id = v_invoice AND customer_id = p_customer FOR UPDATE;
  PERFORM 1 FROM "FindingStatus" WHERE id = p_status AND customer_id = p_customer FOR UPDATE;
  -- The entry must be a qualifying entry of this finding and this customer.
  SELECT * INTO v_target
  FROM "LedgerEntry"
  WHERE id = p_entry AND customer_id = p_customer AND finding_status_id = p_status
    AND kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed');
  IF v_target.id IS NULL THEN
    RAISE EXCEPTION 'A reversal names the entry it undoes.';
  END IF;
  SELECT COALESCE(sum(amount), 0) INTO v_reversed
  FROM "LedgerEntry"
  WHERE customer_id = p_customer AND kind = 'reversed' AND reverses_entry_id = v_target.id;
  IF (p_amount > v_target.amount - v_reversed) IS NOT FALSE THEN
    RAISE EXCEPTION 'A reversal cannot exceed the realized total.';
  END IF;
  -- A reversal is in the currency of the entry it undoes.
  INSERT INTO "LedgerEntry" (
    customer_id, finding_status_id, amount, currency, kind, recorded_by, recorded_by_sub, reverses_entry_id, reason
  ) VALUES (
    p_customer, p_status, p_amount, v_target.currency, 'reversed', btrim(p_recorder_name), btrim(p_recorder_sub), v_target.id, btrim(p_reason)
  ) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Realized money on one finding: qualifying entries net of the reversals that point at them.
-- ---------------------------------------------------------------------------

CREATE FUNCTION finding_realized_net(p_customer uuid, p_status uuid) RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(sum(CASE WHEN l.kind = 'reversed' THEN -l.amount ELSE l.amount END), 0)
  FROM "LedgerEntry" l
  LEFT JOIN "LedgerEntry" t ON t.id = l.reverses_entry_id AND t.customer_id = l.customer_id
  WHERE l.customer_id = p_customer
    AND l.finding_status_id = p_status
    AND (
      l.kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed')
      OR (l.kind = 'reversed' AND t.kind IN ('refund_confirmed', 'credit_issued', 'prepayment_reduction_confirmed'))
    );
$$;

-- ---------------------------------------------------------------------------
-- Only the functions above write the ledger.
-- ---------------------------------------------------------------------------

REVOKE INSERT ON TABLE "LedgerEntry" FROM dd_app;

REVOKE ALL ON FUNCTION record_ledger_entry(uuid, uuid, text, numeric, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION reverse_ledger_entry(uuid, uuid, uuid, numeric, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION finding_realized_net(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_ledger_entry(uuid, uuid, text, numeric, text, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION reverse_ledger_entry(uuid, uuid, uuid, numeric, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION finding_realized_net(uuid, uuid) TO dd_app;
