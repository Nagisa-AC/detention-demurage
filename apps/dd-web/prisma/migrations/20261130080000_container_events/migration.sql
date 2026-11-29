-- Staff-entered container events and the files or links that prove them.
-- dd_app may insert. It may not update or delete. A correction is a new event.

CREATE UNIQUE INDEX "Document_id_customer_id_key" ON "Document"("id", "customer_id");

CREATE TABLE "Evidence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "sha256" VARCHAR(64),
    "byte_size" INTEGER,
    "storage_key" TEXT,
    "content_type" TEXT,
    "url" TEXT,
    "captured_at" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "entered_by" TEXT NOT NULL,
    "entered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Evidence_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Evidence_id_customer_id_key" ON "Evidence"("id", "customer_id");
CREATE UNIQUE INDEX "Evidence_customer_id_sha256_key" ON "Evidence"("customer_id", "sha256");
CREATE INDEX "Evidence_customer_id_idx" ON "Evidence"("customer_id");

ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_source_check"
  CHECK ("source" IN ('gate_receipt', 'terminal_advisory', 'email', 'portal_screenshot', 'other'));

ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_body_check"
  CHECK (
    (
      "storage_key" IS NOT NULL
      AND "sha256" IS NOT NULL
      AND "sha256" ~ '^[0-9a-f]{64}$'
      AND "byte_size" IS NOT NULL
      AND "byte_size" BETWEEN 1 AND 20971520
      AND "content_type" IN ('application/pdf', 'image/png', 'image/jpeg')
      AND "url" IS NULL
      AND "storage_key" = 'evidence/' || "customer_id"::text || '/' || "sha256" || '.' ||
        CASE "content_type"
          WHEN 'application/pdf' THEN 'pdf'
          WHEN 'image/png' THEN 'png'
          ELSE 'jpg'
        END
    )
    OR (
      "storage_key" IS NULL
      AND "sha256" IS NULL
      AND "byte_size" IS NULL
      AND "content_type" IS NULL
      AND "url" IS NOT NULL
      AND "url" ~* '^https?://[^[:space:]]+$'
    )
  );

CREATE TABLE "EvidenceTrip" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "evidence_id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,

    CONSTRAINT "EvidenceTrip_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EvidenceTrip_evidence_id_trip_id_customer_id_key"
  ON "EvidenceTrip"("evidence_id", "trip_id", "customer_id");
CREATE INDEX "EvidenceTrip_customer_id_idx" ON "EvidenceTrip"("customer_id");

ALTER TABLE "EvidenceTrip" ADD CONSTRAINT "EvidenceTrip_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "EvidenceTrip" ADD CONSTRAINT "EvidenceTrip_evidence_id_customer_id_fkey"
  FOREIGN KEY ("evidence_id", "customer_id") REFERENCES "Evidence"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "EvidenceTrip" ADD CONSTRAINT "EvidenceTrip_trip_id_customer_id_fkey"
  FOREIGN KEY ("trip_id", "customer_id") REFERENCES "ContainerTrip"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "ContainerEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "occurred_on" DATE NOT NULL,
    "occurred_time" TIME(6),
    "source_kind" TEXT NOT NULL,
    "document_id" UUID,
    "page" INTEGER,
    "evidence_id" UUID,
    "value_type" TEXT NOT NULL,
    "entered_by" TEXT NOT NULL,
    "entered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT NOT NULL DEFAULT '',
    "supersedes_id" UUID,

    CONSTRAINT "ContainerEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContainerEvent_id_customer_id_key" ON "ContainerEvent"("id", "customer_id");
CREATE UNIQUE INDEX "ContainerEvent_supersedes_id_key"
  ON "ContainerEvent"("supersedes_id") WHERE "supersedes_id" IS NOT NULL;
CREATE INDEX "ContainerEvent_customer_id_idx" ON "ContainerEvent"("customer_id");
CREATE INDEX "ContainerEvent_trip_id_idx" ON "ContainerEvent"("trip_id");

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_trip_id_customer_id_fkey"
  FOREIGN KEY ("trip_id", "customer_id") REFERENCES "ContainerTrip"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_document_id_customer_id_fkey"
  FOREIGN KEY ("document_id", "customer_id") REFERENCES "Document"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_evidence_trip_fkey"
  FOREIGN KEY ("evidence_id", "trip_id", "customer_id")
  REFERENCES "EvidenceTrip"("evidence_id", "trip_id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_supersedes_id_customer_id_fkey"
  FOREIGN KEY ("supersedes_id", "customer_id") REFERENCES "ContainerEvent"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_event_type_check"
  CHECK ("event_type" IN (
    'discharged', 'available', 'gate_out', 'gate_in', 'empty_returned',
    'hold_placed', 'hold_released', 'last_free_day', 'appointment_refused', 'terminal_closed'
  ));

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_source_kind_check"
  CHECK ("source_kind" IN ('invoice_page', 'evidence', 'staff_note'));

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_value_type_check"
  CHECK ("value_type" IN ('extracted', 'customer_asserted', 'staff_asserted', 'verified'));

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_source_shape_check"
  CHECK (
    (
      "source_kind" = 'invoice_page'
      AND "document_id" IS NOT NULL
      AND "page" >= 1
      AND "evidence_id" IS NULL
    )
    OR (
      "source_kind" = 'evidence'
      AND "evidence_id" IS NOT NULL
      AND "document_id" IS NULL
      AND "page" IS NULL
    )
    OR (
      "source_kind" = 'staff_note'
      AND "evidence_id" IS NULL
      AND "document_id" IS NULL
      AND "page" IS NULL
      AND "value_type" IN ('customer_asserted', 'staff_asserted')
    )
  );

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_absence_proof_check"
  CHECK (
    "event_type" NOT IN ('appointment_refused', 'terminal_closed')
    OR "source_kind" IN ('invoice_page', 'evidence')
  );

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_occurred_on_check"
  CHECK ("event_type" = 'last_free_day' OR "occurred_on" <= current_date);

ALTER TABLE "ContainerEvent" ADD CONSTRAINT "ContainerEvent_not_self_check"
  CHECK ("supersedes_id" IS DISTINCT FROM "id");

CREATE FUNCTION container_event_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prior_customer uuid;
  prior_trip uuid;
  prior_type text;
  evidence_key text;
BEGIN
  IF NEW.supersedes_id IS NOT NULL THEN
    IF NEW.supersedes_id = NEW.id THEN
      RAISE EXCEPTION 'An event cannot correct itself.';
    END IF;
    SELECT customer_id, trip_id, event_type
      INTO prior_customer, prior_trip, prior_type
    FROM "ContainerEvent"
    WHERE id = NEW.supersedes_id;
    IF NOT FOUND
       OR prior_customer IS DISTINCT FROM NEW.customer_id
       OR prior_trip IS DISTINCT FROM NEW.trip_id
       OR prior_type IS DISTINCT FROM NEW.event_type THEN
      RAISE EXCEPTION 'A correction must keep the same customer, trip, and event type.';
    END IF;
  END IF;
  IF NEW.value_type = 'verified' THEN
    IF NEW.source_kind = 'evidence' THEN
      SELECT storage_key INTO evidence_key
      FROM "Evidence"
      WHERE id = NEW.evidence_id AND customer_id = NEW.customer_id;
      IF evidence_key IS NULL THEN
        RAISE EXCEPTION 'A verified event needs a stored file.';
      END IF;
    ELSIF NEW.source_kind IS DISTINCT FROM 'invoice_page' THEN
      RAISE EXCEPTION 'A verified event needs a stored file.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER container_event_insert_guard
  BEFORE INSERT ON "ContainerEvent"
  FOR EACH ROW EXECUTE FUNCTION container_event_insert_guard();

CREATE FUNCTION container_event_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A saved container event cannot be edited.';
END;
$$;

CREATE TRIGGER container_event_guard
  BEFORE UPDATE OR DELETE ON "ContainerEvent"
  FOR EACH ROW EXECUTE FUNCTION container_event_guard();

CREATE FUNCTION evidence_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A saved evidence item cannot be edited.';
END;
$$;

CREATE TRIGGER evidence_guard
  BEFORE UPDATE OR DELETE ON "Evidence"
  FOR EACH ROW EXECUTE FUNCTION evidence_guard();

CREATE FUNCTION evidence_trip_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A saved evidence link cannot be edited.';
END;
$$;

CREATE TRIGGER evidence_trip_guard
  BEFORE UPDATE OR DELETE ON "EvidenceTrip"
  FOR EACH ROW EXECUTE FUNCTION evidence_trip_guard();

REVOKE ALL ON TABLE "Evidence", "EvidenceTrip", "ContainerEvent" FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE "Evidence", "EvidenceTrip", "ContainerEvent" TO dd_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "Evidence", "EvidenceTrip", "ContainerEvent" FROM dd_app;
