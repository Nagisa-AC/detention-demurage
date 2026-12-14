-- Staff matching: link a queued charge line to one trip by hand, or decide it belongs to no trip.
--
-- A decision is a "ChargeLineLink" row. It is never deleted and never rewritten: undo, move and
-- expiry fill its end columns once. A trip decision also adds one ChargeAllocation row with
-- match = 'confirmed'; the automatic rows are never edited or deleted.
--
-- One rule says which decision is in effect: charge_line_link_lapse() returns NULL. Every reader
-- uses it through "ChargeLineLinkLive" and "LiveChargeAllocation", and so does the allocator.
-- Deferred triggers stamp a decision as expired, and mark its confirmed allocation stale, in the
-- same transaction as any change that ends it (a line edit or removal, a B/L, port, carrier or
-- other invoice change, a new approval, a replacement or a set-aside). An expired decision never
-- comes back and never blocks a new one.
--
-- Nothing here reads or writes findings, money, rules runs, reports or portal functions.
-- These guards hold as soon as the migration is applied, before the new web app is deployed.

-- ---------------------------------------------------------------------------
-- Container numbers, as dd-core parseContainer reads them
-- ---------------------------------------------------------------------------

-- The ISO 6346 number when it parses (four letters, category U, J or Z, six digits, a passing
-- check digit), after removing spaces and hyphens and uppercasing. NULL otherwise. A failed check
-- digit is never repaired.
CREATE FUNCTION container_number_key(p_text text) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_number text;
  v_sum integer := 0;
  v_char text;
  v_value integer;
  v_check integer;
BEGIN
  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;
  v_number := upper(regexp_replace(p_text, '[[:space:]-]', '', 'g'));
  IF v_number !~ '^[A-Z]{4}[0-9]{7}$' THEN
    RETURN NULL;
  END IF;
  IF substr(v_number, 4, 1) NOT IN ('U', 'J', 'Z') THEN
    RETURN NULL;
  END IF;
  FOR i IN 1..10 LOOP
    v_char := substr(v_number, i, 1);
    IF v_char ~ '[0-9]' THEN
      v_value := v_char::integer;
    ELSE
      -- A=10, then skip multiples of 11 (L=23, V=34).
      v_value := CASE v_char
        WHEN 'A' THEN 10 WHEN 'B' THEN 12 WHEN 'C' THEN 13 WHEN 'D' THEN 14 WHEN 'E' THEN 15
        WHEN 'F' THEN 16 WHEN 'G' THEN 17 WHEN 'H' THEN 18 WHEN 'I' THEN 19 WHEN 'J' THEN 20
        WHEN 'K' THEN 21 WHEN 'L' THEN 23 WHEN 'M' THEN 24 WHEN 'N' THEN 25 WHEN 'O' THEN 26
        WHEN 'P' THEN 27 WHEN 'Q' THEN 28 WHEN 'R' THEN 29 WHEN 'S' THEN 30 WHEN 'T' THEN 31
        WHEN 'U' THEN 32 WHEN 'V' THEN 34 WHEN 'W' THEN 35 WHEN 'X' THEN 36 WHEN 'Y' THEN 37
        WHEN 'Z' THEN 38 END;
    END IF;
    v_sum := v_sum + v_value * (1 << (i - 1));
  END LOOP;
  v_check := v_sum % 11;
  IF v_check = 10 THEN
    v_check := 0;
  END IF;
  IF substr(v_number, 11, 1) IS DISTINCT FROM v_check::text THEN
    RETURN NULL;
  END IF;
  RETURN v_number;
END;
$$;

-- ---------------------------------------------------------------------------
-- Decisions
-- ---------------------------------------------------------------------------

CREATE TABLE "ChargeLineLink" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "charge_line_id" UUID NOT NULL,
  "invoice_id" UUID NOT NULL,
  -- trip: the line belongs to trip_id. no_trip: it belongs to no trip.
  "kind" TEXT NOT NULL,
  "trip_id" UUID,
  -- The confirmed ChargeAllocation this decision added. Trip decisions only.
  "allocation_id" UUID,
  -- The valid container number for a trip decision; the key the checks use for a no_trip decision.
  "container_key" TEXT NOT NULL,
  -- The line's and the invoice's revision when decided. Either one moving on ends the decision.
  "line_revision" BIGINT NOT NULL,
  "invoice_revision" BIGINT NOT NULL,
  "reason" TEXT NOT NULL,
  -- The matching assessment as it stood when the decision was made.
  "assessment" JSONB NOT NULL,
  "decided_by_sub" TEXT NOT NULL,
  "decided_by_name" TEXT NOT NULL,
  "decided_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "decided_event_id" UUID NOT NULL,
  -- The decision this one replaced in a move.
  "supersedes_id" UUID,
  -- undone (by staff), moved (replaced by a later decision) or expired (the line or invoice changed).
  "ended_kind" TEXT,
  "ended_at" TIMESTAMPTZ(6),
  "ended_by_sub" TEXT,
  "ended_by_name" TEXT,
  -- Staff's reason for undone and moved; the lapse code for expired.
  "ended_reason" TEXT,
  "ended_event_id" UUID,
  CONSTRAINT "ChargeLineLink_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ChargeLineLink_kind_check" CHECK (
    ("kind" = 'trip' AND "trip_id" IS NOT NULL AND "allocation_id" IS NOT NULL)
    OR ("kind" = 'no_trip' AND "trip_id" IS NULL AND "allocation_id" IS NULL)
  ),
  CONSTRAINT "ChargeLineLink_reason_check" CHECK (char_length(btrim("reason")) BETWEEN 1 AND 500),
  CONSTRAINT "ChargeLineLink_assessment_check" CHECK (jsonb_typeof("assessment") = 'object'),
  CONSTRAINT "ChargeLineLink_end_check" CHECK (
    ("ended_kind" IS NULL AND "ended_at" IS NULL AND "ended_by_sub" IS NULL AND "ended_by_name" IS NULL
      AND "ended_reason" IS NULL AND "ended_event_id" IS NULL)
    OR ("ended_kind" IN ('undone', 'moved') AND "ended_at" IS NOT NULL AND "ended_by_sub" IS NOT NULL
      AND "ended_by_name" IS NOT NULL AND char_length(btrim("ended_reason")) BETWEEN 1 AND 500
      AND "ended_event_id" IS NOT NULL)
    OR ("ended_kind" = 'expired' AND "ended_at" IS NOT NULL AND "ended_by_sub" IS NULL AND "ended_by_name" IS NULL
      AND "ended_reason" IN ('line_edited', 'line_removed', 'invoice_edited', 'approval_changed',
                             'invoice_replaced', 'invoice_set_aside', 'link_cleared')
      AND "ended_event_id" IS NOT NULL)
  ),
  CONSTRAINT "ChargeLineLink_line_fkey" FOREIGN KEY ("charge_line_id", "customer_id")
    REFERENCES "ChargeLine"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChargeLineLink_invoice_fkey" FOREIGN KEY ("invoice_id", "customer_id")
    REFERENCES "Invoice"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChargeLineLink_trip_fkey" FOREIGN KEY ("trip_id", "customer_id")
    REFERENCES "ContainerTrip"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChargeLineLink_allocation_fkey" FOREIGN KEY ("allocation_id", "customer_id")
    REFERENCES "ChargeAllocation"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChargeLineLink_decided_event_fkey" FOREIGN KEY ("decided_event_id")
    REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "ChargeLineLink_ended_event_fkey" FOREIGN KEY ("ended_event_id")
    REFERENCES "AuditEvent"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ChargeLineLink_id_customer_id_key" ON "ChargeLineLink"("id", "customer_id");
ALTER TABLE "ChargeLineLink" ADD CONSTRAINT "ChargeLineLink_supersedes_fkey" FOREIGN KEY ("supersedes_id", "customer_id")
  REFERENCES "ChargeLineLink"("id", "customer_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
-- At most one open decision per line. Ended decisions never block a new one.
CREATE UNIQUE INDEX "ChargeLineLink_open_line_key" ON "ChargeLineLink"("charge_line_id") WHERE "ended_at" IS NULL;
CREATE UNIQUE INDEX "ChargeLineLink_allocation_key" ON "ChargeLineLink"("allocation_id") WHERE "allocation_id" IS NOT NULL;
CREATE UNIQUE INDEX "ChargeLineLink_supersedes_key" ON "ChargeLineLink"("supersedes_id") WHERE "supersedes_id" IS NOT NULL;
CREATE INDEX "ChargeLineLink_customer_id_idx" ON "ChargeLineLink"("customer_id");
CREATE INDEX "ChargeLineLink_charge_line_id_idx" ON "ChargeLineLink"("charge_line_id");
CREATE INDEX "ChargeLineLink_invoice_id_idx" ON "ChargeLineLink"("invoice_id");
CREATE INDEX "ChargeLineLink_trip_id_idx" ON "ChargeLineLink"("trip_id");

-- A decision is kept. Ending it fills the end columns once and changes nothing else.
CREATE FUNCTION charge_line_link_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A matching decision is kept.';
  END IF;
  IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.charge_line_id IS DISTINCT FROM OLD.charge_line_id OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.allocation_id IS DISTINCT FROM OLD.allocation_id OR NEW.container_key IS DISTINCT FROM OLD.container_key
     OR NEW.line_revision IS DISTINCT FROM OLD.line_revision OR NEW.invoice_revision IS DISTINCT FROM OLD.invoice_revision
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.assessment IS DISTINCT FROM OLD.assessment
     OR NEW.decided_by_sub IS DISTINCT FROM OLD.decided_by_sub OR NEW.decided_by_name IS DISTINCT FROM OLD.decided_by_name
     OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decided_event_id IS DISTINCT FROM OLD.decided_event_id
     OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id THEN
    RAISE EXCEPTION 'A matching decision is kept.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER charge_line_link_immutable
  BEFORE UPDATE OR DELETE ON "ChargeLineLink"
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_immutable();

-- ---------------------------------------------------------------------------
-- The one rule: is this open decision still in effect?
-- ---------------------------------------------------------------------------

-- NULL while the decision holds. Otherwise why it lapsed. Every check fails closed.
CREATE FUNCTION charge_line_link_lapse(p_link "ChargeLineLink") RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line record;
  v_invoice record;
  v_trip text;
  v_stale boolean;
BEGIN
  SELECT l.retired, l.since_revision, l.container, l.invoice_id INTO v_line
  FROM "ChargeLine" l
  WHERE l.id = p_link.charge_line_id AND l.customer_id = p_link.customer_id;
  IF NOT FOUND OR v_line.retired IS NOT FALSE THEN
    RETURN 'line_removed';
  END IF;
  IF v_line.since_revision IS DISTINCT FROM p_link.line_revision THEN
    RETURN 'line_edited';
  END IF;
  IF invoice_replaced(p_link.invoice_id) IS NOT FALSE THEN
    RETURN 'invoice_replaced';
  END IF;
  IF invoice_set_aside_id(p_link.invoice_id) IS NOT NULL THEN
    RETURN 'invoice_set_aside';
  END IF;
  SELECT i.review_revision INTO v_invoice
  FROM "Invoice" i
  WHERE i.id = p_link.invoice_id AND i.customer_id = p_link.customer_id;
  IF NOT FOUND OR v_invoice.review_revision IS DISTINCT FROM p_link.invoice_revision THEN
    RETURN 'invoice_edited';
  END IF;
  IF invoice_is_approved(p_link.customer_id, p_link.invoice_id) IS NOT TRUE THEN
    RETURN 'approval_changed';
  END IF;
  IF p_link.kind = 'trip' THEN
    SELECT a.stale INTO v_stale
    FROM "ChargeAllocation" a
    WHERE a.id = p_link.allocation_id AND a.customer_id = p_link.customer_id
      AND a.charge_line_id = p_link.charge_line_id AND a.trip_id = p_link.trip_id AND a.match = 'confirmed';
    IF NOT FOUND OR v_stale IS NOT FALSE THEN
      RETURN 'link_cleared';
    END IF;
    SELECT t.container INTO v_trip
    FROM "ContainerTrip" t
    WHERE t.id = p_link.trip_id AND t.customer_id = p_link.customer_id;
    IF NOT FOUND OR v_trip IS DISTINCT FROM container_number_key(v_line.container) THEN
      RETURN 'line_edited';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- Decisions in effect now. Every reader and the allocator use this, never "ChargeLineLink" alone.
CREATE VIEW "ChargeLineLinkLive" AS
  SELECT k.*
  FROM "ChargeLineLink" k
  WHERE k.ended_at IS NULL AND charge_line_link_lapse(k) IS NULL;

-- Allocations in effect now: automatic suggestions that are not stale, and confirmed links whose
-- decision is in effect. Every reader of current trip links uses this.
CREATE VIEW "LiveChargeAllocation" AS
  SELECT a.*
  FROM "ChargeAllocation" a
  WHERE a.stale = false
    AND (
      a.match = 'suggested'
      OR EXISTS (
        SELECT 1 FROM "ChargeLineLinkLive" k
        WHERE k.allocation_id = a.id AND k.customer_id = a.customer_id
      )
    );

-- ---------------------------------------------------------------------------
-- Expiry
-- ---------------------------------------------------------------------------

-- Ends every open decision on the invoice (or the customer) that no longer holds, with an audit
-- event, and marks its confirmed allocation stale. Idempotent. Safe for dd_app: it only ends
-- decisions the rule already treats as lapsed.
CREATE FUNCTION expire_charge_line_links(p_customer uuid, p_invoice uuid) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_link "ChargeLineLink";
  v_lapse text;
  v_event uuid;
  v_count integer := 0;
BEGIN
  FOR v_link IN
    SELECT * FROM "ChargeLineLink" k
    WHERE k.customer_id = p_customer AND k.ended_at IS NULL
      AND (p_invoice IS NULL OR k.invoice_id = p_invoice)
    ORDER BY k.id
    FOR UPDATE
  LOOP
    v_lapse := charge_line_link_lapse(v_link);
    IF v_lapse IS NULL THEN
      CONTINUE;
    END IF;
    INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
    VALUES (p_customer, 'Tidemark', 'charge_line_link_expired', jsonb_build_object(
      'link_id', v_link.id,
      'charge_line_id', v_link.charge_line_id,
      'invoice_id', v_link.invoice_id,
      'kind', v_link.kind,
      'trip_id', v_link.trip_id,
      'allocation_id', v_link.allocation_id,
      'lapse', v_lapse
    ))
    RETURNING id INTO v_event;
    UPDATE "ChargeLineLink"
    SET ended_kind = 'expired', ended_at = now(), ended_reason = v_lapse, ended_event_id = v_event
    WHERE id = v_link.id;
    IF v_link.allocation_id IS NOT NULL THEN
      UPDATE "ChargeAllocation" SET stale = true
      WHERE id = v_link.allocation_id AND customer_id = p_customer AND stale = false;
    END IF;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

-- At commit, after any change that can end a decision, end the ones that no longer hold. Deferred,
-- so the reason is read from the final state of the transaction (a line edit also bumps the
-- invoice's revision, and is still reported as a line edit).
CREATE FUNCTION charge_line_link_expire_trigger() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_customer uuid;
  v_invoice uuid;
BEGIN
  IF TG_TABLE_NAME = 'Invoice' THEN
    v_customer := NEW.customer_id;
    v_invoice := NEW.id;
  ELSIF TG_TABLE_NAME = 'ChargeAllocation' THEN
    v_customer := NEW.customer_id;
    SELECT l.invoice_id INTO v_invoice FROM "ChargeLine" l WHERE l.id = NEW.charge_line_id AND l.customer_id = NEW.customer_id;
  ELSE
    v_customer := NEW.customer_id;
    v_invoice := NEW.invoice_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ChargeLineLink" k
    WHERE k.customer_id = v_customer AND k.invoice_id = v_invoice AND k.ended_at IS NULL
  ) THEN
    PERFORM expire_charge_line_links(v_customer, v_invoice);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER charge_line_link_expire_on_line
  AFTER UPDATE ON "ChargeLine" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_expire_trigger();
CREATE CONSTRAINT TRIGGER charge_line_link_expire_on_invoice
  AFTER UPDATE ON "Invoice" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_expire_trigger();
CREATE CONSTRAINT TRIGGER charge_line_link_expire_on_set_aside
  AFTER INSERT OR UPDATE ON "InvoiceSetAside" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_expire_trigger();
CREATE CONSTRAINT TRIGGER charge_line_link_expire_on_reread
  AFTER INSERT OR UPDATE ON "InvoiceReread" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_expire_trigger();
CREATE CONSTRAINT TRIGGER charge_line_link_expire_on_allocation
  AFTER UPDATE ON "ChargeAllocation" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION charge_line_link_expire_trigger();

-- ---------------------------------------------------------------------------
-- Direct writes
-- ---------------------------------------------------------------------------

-- A confirmed allocation is written only by link_charge_line. No allocation of any kind may be
-- added for a line with an open decision: that keeps a no_trip line away from the allocator,
-- including an older allocator process that does not know about decisions.
CREATE FUNCTION charge_allocation_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  owner_name text;
BEGIN
  SELECT r.rolname INTO owner_name
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public' AND p.proname = 'link_charge_line';
  IF current_user IS NOT DISTINCT FROM owner_name THEN
    RETURN NEW;
  END IF;
  IF NEW.match IS DISTINCT FROM 'suggested' OR NEW.stale IS NOT FALSE
     OR NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A confirmed link is written only by staff matching.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ChargeLineLink" k
    WHERE k.charge_line_id = NEW.charge_line_id AND k.customer_id = NEW.customer_id AND k.ended_at IS NULL
      AND charge_line_link_lapse(k) IS NULL
  ) THEN
    RAISE EXCEPTION 'This line was matched by hand. The checks leave it alone.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER charge_allocation_before_insert
  BEFORE INSERT ON "ChargeAllocation"
  FOR EACH ROW EXECUTE FUNCTION charge_allocation_before_insert();

-- The existing update guard lets only the review functions mark an allocation stale. The matching
-- functions run as the same owner, so they pass it too. A stale allocation never comes back.

-- ---------------------------------------------------------------------------
-- Staff actions
-- ---------------------------------------------------------------------------

-- Locks the customer (the allocator's lock), then the line's invoice, and checks what the form saw.
-- Returns the line. Raises a plain sentence for staff.
CREATE FUNCTION charge_line_link_prepare(
  p_customer uuid, p_line uuid, p_invoice_revision bigint, p_line_revision bigint, p_open_link uuid
) RETURNS "ChargeLine"
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_line "ChargeLine";
  v_invoice record;
  v_open uuid;
BEGIN
  PERFORM 1 FROM "Customer" WHERE id = p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That customer was not found.';
  END IF;
  SELECT l.invoice_id INTO v_invoice FROM "ChargeLine" l WHERE l.id = p_line AND l.customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That line was not found.';
  END IF;
  PERFORM 1 FROM "Invoice" i WHERE i.id = v_invoice.invoice_id AND i.customer_id = p_customer FOR UPDATE;
  -- End anything that no longer holds before reading the open decision.
  PERFORM expire_charge_line_links(p_customer, v_invoice.invoice_id);
  SELECT * INTO v_line FROM "ChargeLine" l WHERE l.id = p_line AND l.customer_id = p_customer;
  SELECT i.review_revision, invoice_is_approved(p_customer, i.id) AS approved INTO v_invoice
  FROM "Invoice" i WHERE i.id = v_line.invoice_id AND i.customer_id = p_customer;
  IF v_invoice.review_revision IS DISTINCT FROM p_invoice_revision
     OR v_line.since_revision IS DISTINCT FROM p_line_revision THEN
    RAISE EXCEPTION 'This line changed since you opened it. Reload and try again.';
  END IF;
  SELECT k.id INTO v_open FROM "ChargeLineLink" k
  WHERE k.charge_line_id = p_line AND k.customer_id = p_customer AND k.ended_at IS NULL;
  IF v_open IS DISTINCT FROM p_open_link THEN
    RAISE EXCEPTION 'This line changed since you opened it. Reload and try again.';
  END IF;
  IF v_line.retired IS NOT FALSE THEN
    RAISE EXCEPTION 'This line was removed from the invoice.';
  END IF;
  IF invoice_replaced(v_line.invoice_id) IS NOT FALSE THEN
    RAISE EXCEPTION 'This invoice was replaced by a new read.';
  END IF;
  IF invoice_set_aside_id(v_line.invoice_id) IS NOT NULL THEN
    RAISE EXCEPTION 'This invoice is set aside.';
  END IF;
  IF v_invoice.approved IS NOT TRUE THEN
    RAISE EXCEPTION 'Only lines on approved invoices can be matched.';
  END IF;
  RETURN v_line;
END;
$$;

-- Ends an open decision as undone or moved, with an audit event, and marks its allocation stale.
CREATE FUNCTION charge_line_link_end(
  p_link uuid, p_kind text, p_reason text, p_sub text, p_name text, p_moved_to uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_link "ChargeLineLink";
  v_event uuid;
BEGIN
  SELECT * INTO v_link FROM "ChargeLineLink" WHERE id = p_link AND ended_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This line changed since you opened it. Reload and try again.';
  END IF;
  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (v_link.customer_id, p_name,
    CASE p_kind WHEN 'moved' THEN 'charge_line_link_moved' ELSE 'charge_line_link_undone' END,
    jsonb_build_object(
      'link_id', v_link.id,
      'charge_line_id', v_link.charge_line_id,
      'invoice_id', v_link.invoice_id,
      'kind', v_link.kind,
      'trip_id', v_link.trip_id,
      'allocation_id', v_link.allocation_id,
      'reason', p_reason,
      'moved_to', p_moved_to,
      'reviewer_sub', p_sub,
      'reviewer_name', p_name
    ))
  RETURNING id INTO v_event;
  UPDATE "ChargeLineLink"
  SET ended_kind = p_kind, ended_at = now(), ended_by_sub = p_sub, ended_by_name = p_name,
      ended_reason = p_reason, ended_event_id = v_event
  WHERE id = v_link.id;
  IF v_link.allocation_id IS NOT NULL THEN
    UPDATE "ChargeAllocation" SET stale = true
    WHERE id = v_link.allocation_id AND customer_id = v_link.customer_id AND stale = false;
  END IF;
END;
$$;

-- Records a decision for one line: kind 'trip' with p_trip, or 'no_trip'. p_open_link is the open
-- decision the form showed (NULL for none); when it is set, this is a move and both happen or
-- neither does. p_assessment is the matching assessment the form computed in this transaction.
CREATE FUNCTION link_charge_line(
  p_customer uuid,
  p_line uuid,
  p_invoice_revision bigint,
  p_line_revision bigint,
  p_open_link uuid,
  p_kind text,
  p_trip uuid,
  p_reason text,
  p_assessment jsonb,
  p_sub text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_line "ChargeLine";
  v_open "ChargeLineLink";
  v_key text;
  v_trip_container text;
  v_allocation uuid;
  v_event uuid;
  v_id uuid := gen_random_uuid();
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Enter a reason for this decision.';
  END IF;
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Keep the reason to 500 characters.';
  END IF;
  IF p_kind IS DISTINCT FROM 'trip' AND p_kind IS DISTINCT FROM 'no_trip' THEN
    RAISE EXCEPTION 'Choose a trip or no trip.';
  END IF;
  IF p_kind = 'trip' AND p_trip IS NULL THEN
    RAISE EXCEPTION 'Choose a trip or no trip.';
  END IF;
  IF p_kind = 'no_trip' AND p_trip IS NOT NULL THEN
    RAISE EXCEPTION 'Choose a trip or no trip.';
  END IF;
  IF p_assessment IS NULL OR jsonb_typeof(p_assessment) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The matching assessment is missing. Reload and try again.';
  END IF;

  v_line := charge_line_link_prepare(p_customer, p_line, p_invoice_revision, p_line_revision, p_open_link);

  -- Lock order: customer, invoice, decisions, then allocations.
  IF p_open_link IS NOT NULL THEN
    SELECT * INTO v_open FROM "ChargeLineLink" WHERE id = p_open_link AND customer_id = p_customer FOR UPDATE;
  END IF;
  PERFORM 1 FROM "ChargeAllocation" a
  WHERE a.charge_line_id = p_line AND a.customer_id = p_customer AND a.stale = false
  ORDER BY a.id
  FOR UPDATE;

  -- Only lines the checks left unlinked. Overriding a suggested link is not part of staff matching.
  IF EXISTS (
    SELECT 1 FROM "ChargeAllocation" a
    WHERE a.charge_line_id = p_line AND a.customer_id = p_customer AND a.stale = false
      AND a.id IS DISTINCT FROM v_open.allocation_id
  ) THEN
    RAISE EXCEPTION 'The checks already linked this line to a trip.';
  END IF;

  v_key := container_number_key(v_line.container);
  IF p_kind = 'trip' THEN
    IF v_key IS NULL THEN
      RAISE EXCEPTION 'This line''s container number is not valid. Correct it in review before linking it to a trip.';
    END IF;
    SELECT t.container INTO v_trip_container FROM "ContainerTrip" t WHERE t.id = p_trip AND t.customer_id = p_customer;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That trip was not found.';
    END IF;
    IF v_trip_container IS DISTINCT FROM v_key THEN
      RAISE EXCEPTION 'That trip is for another container.';
    END IF;
    IF v_open.kind = 'trip' AND v_open.trip_id = p_trip THEN
      RAISE EXCEPTION 'This line is already linked to that trip.';
    END IF;
  ELSIF v_open.kind = 'no_trip' THEN
    RAISE EXCEPTION 'This line is already marked as belonging to no trip.';
  END IF;

  IF p_open_link IS NOT NULL THEN
    PERFORM charge_line_link_end(p_open_link, 'moved', v_reason, p_sub, p_name, v_id);
  END IF;

  IF p_kind = 'trip' THEN
    INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match", confirmed_by, confirmed_at)
    VALUES (p_customer, p_line, p_trip, 'confirmed', p_name, now())
    RETURNING id INTO v_allocation;
  END IF;

  INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
  VALUES (p_customer, p_name, 'charge_line_link', jsonb_build_object(
    'link_id', v_id,
    'charge_line_id', p_line,
    'invoice_id', v_line.invoice_id,
    'line_id', v_line.line_id,
    'kind', p_kind,
    'trip_id', p_trip,
    'allocation_id', v_allocation,
    'reason', v_reason,
    'supersedes_id', p_open_link,
    'line_revision', v_line.since_revision,
    'invoice_revision', p_invoice_revision,
    'reviewer_sub', p_sub,
    'reviewer_name', p_name
  ))
  RETURNING id INTO v_event;

  INSERT INTO "ChargeLineLink" (
    id, customer_id, charge_line_id, invoice_id, kind, trip_id, allocation_id, container_key,
    line_revision, invoice_revision, reason, assessment, decided_by_sub, decided_by_name,
    decided_event_id, supersedes_id
  ) VALUES (
    v_id, p_customer, p_line, v_line.invoice_id, p_kind, p_trip, v_allocation,
    COALESCE(v_key, upper(regexp_replace(btrim(v_line.container), '[[:space:]-]', '', 'g'))),
    v_line.since_revision, p_invoice_revision, v_reason, p_assessment, p_sub, p_name,
    v_event, p_open_link
  );
  RETURN v_id;
END;
$$;

-- Undoes the open decision the form showed. The decision, its allocation and both events are kept.
-- The line goes back to the queue and the checks may link it again on their next run.
CREATE FUNCTION undo_charge_line_link(
  p_customer uuid,
  p_link uuid,
  p_invoice_revision bigint,
  p_line_revision bigint,
  p_reason text,
  p_sub text,
  p_name text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_line uuid;
BEGIN
  PERFORM review_reviewer(p_sub, p_name);
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Enter a reason for undoing this decision.';
  END IF;
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Keep the reason to 500 characters.';
  END IF;
  SELECT k.charge_line_id INTO v_line FROM "ChargeLineLink" k WHERE k.id = p_link AND k.customer_id = p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That decision was not found.';
  END IF;
  -- The same checks as a new decision. A decision that no longer holds is expired first, so the
  -- open decision no longer matches p_link and the form is refused as stale.
  PERFORM charge_line_link_prepare(p_customer, v_line, p_invoice_revision, p_line_revision, p_link);
  PERFORM 1 FROM "ChargeAllocation" a
  WHERE a.charge_line_id = v_line AND a.customer_id = p_customer AND a.stale = false
  ORDER BY a.id
  FOR UPDATE;
  PERFORM charge_line_link_end(p_link, 'undone', v_reason, p_sub, p_name, NULL);
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

-- dd_app reads decisions and writes them only through link_charge_line and undo_charge_line_link.
-- The schema's default privileges grant dd_app writes on every new table and view; take them back.
-- Both views are simple enough to be auto-updatable, so they need it too.
REVOKE ALL ON TABLE "ChargeLineLink", "ChargeLineLinkLive", "LiveChargeAllocation" FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE "ChargeLineLink", "ChargeLineLinkLive", "LiveChargeAllocation" FROM dd_app;
GRANT SELECT ON TABLE "ChargeLineLink", "ChargeLineLinkLive", "LiveChargeAllocation" TO dd_app;

REVOKE ALL ON FUNCTION container_number_key(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_link_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_link_lapse("ChargeLineLink") FROM PUBLIC;
REVOKE ALL ON FUNCTION expire_charge_line_links(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_link_expire_trigger() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_allocation_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_link_prepare(uuid, uuid, bigint, bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION charge_line_link_end(uuid, text, text, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION link_charge_line(uuid, uuid, bigint, bigint, uuid, text, uuid, text, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION undo_charge_line_link(uuid, uuid, bigint, bigint, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION container_number_key(text) TO dd_app;
GRANT EXECUTE ON FUNCTION charge_line_link_lapse("ChargeLineLink") TO dd_app;
GRANT EXECUTE ON FUNCTION expire_charge_line_links(uuid, uuid) TO dd_app;
GRANT EXECUTE ON FUNCTION link_charge_line(uuid, uuid, bigint, bigint, uuid, text, uuid, text, jsonb, text, text) TO dd_app;
GRANT EXECUTE ON FUNCTION undo_charge_line_link(uuid, uuid, bigint, bigint, text, text, text) TO dd_app;
