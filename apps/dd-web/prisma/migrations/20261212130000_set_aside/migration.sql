-- H4b: set aside invoices that still can't be read, and the export gate change.
--
-- A set-aside invoice is excluded from the export gate's unapproved count and listed in the
-- report as Not audited. Set aside never means reviewed, approved, valid, invalid or $0.
-- InvoiceSetAside is written only through set_invoice_aside and undo_invoice_aside. These guards
-- hold as soon as the migration is applied, before the new web app or worker is deployed.

CREATE TABLE "InvoiceSetAside" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "invoice_id" UUID NOT NULL,
  "reason" TEXT NOT NULL,
  "set_by_sub" TEXT NOT NULL,
  "set_by_name" TEXT NOT NULL,
  "set_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "set_event_id" UUID NOT NULL,
  "undone_by_sub" TEXT,
  "undone_by_name" TEXT,
  "undone_at" TIMESTAMPTZ(6),
  "undone_event_id" UUID,
  CONSTRAINT "InvoiceSetAside_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "InvoiceSetAside_reason_check" CHECK (char_length(btrim("reason")) BETWEEN 1 AND 500),
  CONSTRAINT "InvoiceSetAside_undo_check" CHECK (
    ("undone_at" IS NULL) = ("undone_by_sub" IS NULL)
    AND ("undone_at" IS NULL) = ("undone_by_name" IS NULL)
    AND ("undone_at" IS NULL) = ("undone_event_id" IS NULL)
  ),
  CONSTRAINT "InvoiceSetAside_invoice_fkey" FOREIGN KEY ("invoice_id", "customer_id")
    REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "InvoiceSetAside_current_key" ON "InvoiceSetAside"("invoice_id") WHERE "undone_at" IS NULL;
CREATE INDEX "InvoiceSetAside_customer_id_idx" ON "InvoiceSetAside"("customer_id");

-- A decision keeps its reason. Undo fills the undo columns once and changes nothing else.
CREATE FUNCTION invoice_set_aside_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A set-aside decision is kept.';
  END IF;
  IF OLD.undone_at IS NOT NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.set_by_sub IS DISTINCT FROM OLD.set_by_sub OR NEW.set_by_name IS DISTINCT FROM OLD.set_by_name
     OR NEW.set_at IS DISTINCT FROM OLD.set_at OR NEW.set_event_id IS DISTINCT FROM OLD.set_event_id THEN
    RAISE EXCEPTION 'A set-aside decision is kept.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invoice_set_aside_immutable
  BEFORE UPDATE OR DELETE ON "InvoiceSetAside"
  FOR EACH ROW EXECUTE FUNCTION invoice_set_aside_immutable();

-- The issued report's exact Not audited list. Older reports have none.
ALTER TABLE "ReportExport" ADD COLUMN "not_audited" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ---------------------------------------------------------------------------
-- Read helpers.
-- ---------------------------------------------------------------------------

-- The current set-aside decision id, or null.
CREATE FUNCTION invoice_set_aside_id(invoice uuid) RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT s.id FROM "InvoiceSetAside" s WHERE s.invoice_id = invoice AND s.undone_at IS NULL;
$$;

-- H4a's completion check, plus: a set-aside original cannot be replaced.
CREATE OR REPLACE FUNCTION invoice_reread_open(invoice uuid) RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT invoice_replaced(i.id) IS FALSE
     AND invoice_is_approved(i.customer_id, i.id) IS FALSE
     AND invoice_read_incomplete(i.id) IS TRUE
     AND invoice_has_history(i.id) IS FALSE
     AND invoice_set_aside_id(i.id) IS NULL
  FROM "Invoice" i
  WHERE i.id = invoice;
$$;

-- Where an incomplete invoice stands for a re-read. Null when its read is complete or it is approved.
-- eligible, replaced, set_aside, pending, history, no_document.
CREATE OR REPLACE FUNCTION invoice_reread_status(invoice uuid) RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_customer uuid;
  v_key text;
BEGIN
  SELECT i.customer_id, d.storage_key INTO v_customer, v_key
  FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id
  WHERE i.id = invoice;
  IF v_customer IS NULL THEN
    RETURN NULL;
  END IF;
  IF invoice_replaced(invoice) THEN
    RETURN 'replaced';
  END IF;
  IF invoice_is_approved(v_customer, invoice) IS NOT FALSE OR invoice_read_incomplete(invoice) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF invoice_set_aside_id(invoice) IS NOT NULL THEN
    RETURN 'set_aside';
  END IF;
  IF EXISTS (SELECT 1 FROM "InvoiceReread" r WHERE r.invoice_id = invoice AND r.outcome IS NULL) THEN
    RETURN 'pending';
  END IF;
  IF invoice_has_history(invoice) IS NOT FALSE THEN
    RETURN 'history';
  END IF;
  IF v_key IS NULL THEN
    RETURN 'no_document';
  END IF;
  RETURN 'eligible';
END;
$$;

-- What the export gate does with one invoice: approved (included), set_aside (listed as Not audited),
-- replaced (left out), or blocks.
CREATE FUNCTION invoice_export_state(p_customer uuid, p_invoice uuid) RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN invoice_replaced(p_invoice) THEN 'replaced'
    WHEN invoice_is_approved(p_customer, p_invoice) IS TRUE THEN 'approved'
    WHEN invoice_set_aside_id(p_invoice) IS NOT NULL THEN 'set_aside'
    ELSE 'blocks'
  END;
$$;

-- The decisions a report is built on. Captured when the export is queued and compared again under
-- the customer lock before the report is issued. Unapproved invoices are not part of it, so a new
-- upload after queueing does not change it.
CREATE FUNCTION report_scope(p_customer uuid) RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'approved', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(i.id, i.approved_event_id, i.approved_revision) ORDER BY i.id)
      FROM "Invoice" i
      WHERE i.customer_id = p_customer AND invoice_export_state(p_customer, i.id) = 'approved'
    ), '[]'::jsonb),
    'set_aside', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(s.invoice_id, s.id) ORDER BY s.invoice_id)
      FROM "InvoiceSetAside" s
      WHERE s.customer_id = p_customer AND s.undone_at IS NULL AND invoice_export_state(p_customer, s.invoice_id) = 'set_aside'
    ), '[]'::jsonb),
    'replaced', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(r.invoice_id, r.replacement_invoice_id) ORDER BY r.invoice_id)
      FROM "InvoiceReread" r
      WHERE r.customer_id = p_customer AND r.outcome = 'replaced'
    ), '[]'::jsonb)
  );
$$;

-- A set-aside invoice cannot be approved either, until the decision is undone.
CREATE OR REPLACE FUNCTION invoice_approval_scope_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.approved_revision IS NOT NULL
     AND (NEW.approved_revision IS DISTINCT FROM OLD.approved_revision
          OR NEW.approved_event_id IS DISTINCT FROM OLD.approved_event_id) THEN
    IF invoice_replaced(NEW.id) IS NOT FALSE THEN
      RAISE EXCEPTION 'This invoice was replaced by a new read. Approve the new read instead.';
    END IF;
    IF invoice_set_aside_id(NEW.id) IS NOT NULL THEN
      RAISE EXCEPTION 'This invoice is set aside. Undo that before approving it.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Writers. Lock order is customer, then invoice.
-- ---------------------------------------------------------------------------
CREATE FUNCTION set_invoice_aside(p_customer uuid, p_invoice uuid, p_reason text, p_sub text, p_name text) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_status text;
  v_event uuid;
  v_id uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Enter a reason for setting this invoice aside.';
  END IF;
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Keep the reason to 500 characters.';
  END IF;
  PERFORM reread_lock(p_customer, p_invoice);
  v_status := invoice_reread_status(p_invoice);
  IF v_status = 'set_aside' THEN
    RAISE EXCEPTION 'This invoice is already set aside.';
  ELSIF v_status = 'replaced' THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read. It cannot be set aside.';
  ELSIF v_status = 'pending' THEN
    RAISE EXCEPTION 'A re-read of this invoice is still running. Wait for it to finish.';
  ELSIF v_status = 'history' THEN
    RAISE EXCEPTION 'This invoice has approval, finding or money history. It cannot be set aside.';
  ELSIF v_status IS NULL THEN
    RAISE EXCEPTION 'Only an invoice whose stored read is incomplete can be set aside.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'invoice_set_aside',
          jsonb_build_object('invoice_id', p_invoice, 'reason', v_reason, 'reviewer_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  INSERT INTO "InvoiceSetAside" (customer_id, invoice_id, reason, set_by_sub, set_by_name, set_event_id)
  VALUES (p_customer, p_invoice, v_reason, btrim(p_sub), btrim(p_name), v_event)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- p_decision is the set-aside the reviewer saw. If it is no longer the active one (it was undone,
-- or undone and replaced by a new set-aside), the undo is refused, so a stale tab can't undo a
-- newer decision.
CREATE FUNCTION undo_invoice_aside(p_customer uuid, p_invoice uuid, p_decision uuid, p_sub text, p_name text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
  v_event uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  PERFORM reread_lock(p_customer, p_invoice);
  SELECT id INTO v_id FROM "InvoiceSetAside"
  WHERE invoice_id = p_invoice AND customer_id = p_customer AND undone_at IS NULL
  FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'This invoice is not set aside.';
  END IF;
  IF (v_id = p_decision) IS NOT TRUE THEN
    RAISE EXCEPTION 'This changed since you opened it. Reload.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, btrim(p_name), 'invoice_set_aside_undone',
          jsonb_build_object('invoice_id', p_invoice, 'set_aside_id', v_id, 'reviewer_sub', btrim(p_sub)))
  RETURNING id INTO v_event;
  UPDATE "InvoiceSetAside"
  SET undone_by_sub = btrim(p_sub), undone_by_name = btrim(p_name), undone_at = clock_timestamp(), undone_event_id = v_event
  WHERE id = v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants. dd_app reads InvoiceSetAside and writes it only through the functions.
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE "InvoiceSetAside" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "InvoiceSetAside" FROM dd_app;
GRANT SELECT ON TABLE "InvoiceSetAside" TO dd_app;

REVOKE ALL ON FUNCTION invoice_set_aside_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_set_aside_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION invoice_export_state(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION report_scope(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION set_invoice_aside(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION undo_invoice_aside(uuid, uuid, uuid, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION invoice_set_aside_immutable() TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_set_aside_id(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION invoice_export_state(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION report_scope(uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION set_invoice_aside(uuid, uuid, text, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION undo_invoice_aside(uuid, uuid, uuid, text, text) TO dd_app;
