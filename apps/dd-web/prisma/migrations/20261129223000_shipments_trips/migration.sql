-- Shipments, container trips, and charge allocations sit beside the existing tables.
-- Nothing here is dropped. Booking and origin stay null. No link is confirmed.
-- The migration does not copy charge lines. The allocate command does that.

CREATE UNIQUE INDEX "Invoice_id_customer_id_key" ON "Invoice"("id", "customer_id");
CREATE UNIQUE INDEX "ChargeLine_id_customer_id_key" ON "ChargeLine"("id", "customer_id");

CREATE TABLE "Biller" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "party_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Biller_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Biller_id_customer_id_key" ON "Biller"("id", "customer_id");
CREATE UNIQUE INDEX "Biller_customer_id_party_id_key" ON "Biller"("customer_id", "party_id");
CREATE INDEX "Biller_customer_id_idx" ON "Biller"("customer_id");

ALTER TABLE "Biller" ADD CONSTRAINT "Biller_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "Biller" ADD CONSTRAINT "Biller_kind_check"
  CHECK (kind IN ('ocean_carrier', 'nvocc', 'terminal', 'trucker', 'chassis_provider'));

ALTER TABLE "Invoice" ADD COLUMN "biller_id" UUID;
CREATE INDEX "Invoice_biller_id_idx" ON "Invoice"("biller_id");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_biller_id_customer_id_fkey"
  FOREIGN KEY ("biller_id", "customer_id") REFERENCES "Biller"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE TABLE "Shipment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "source_invoice_id" UUID NOT NULL,
    "bl_number" TEXT,
    "bl_page" INTEGER,
    "port_of_discharge" TEXT,
    "port_page" INTEGER,
    "booking" TEXT,
    "origin" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Shipment_id_customer_id_key" ON "Shipment"("id", "customer_id");
CREATE UNIQUE INDEX "Shipment_customer_bl_key" ON "Shipment"("customer_id", upper(btrim("bl_number")))
  WHERE "bl_number" IS NOT NULL;
CREATE UNIQUE INDEX "Shipment_customer_invoice_no_bl" ON "Shipment"("customer_id", "source_invoice_id")
  WHERE "bl_number" IS NULL;
CREATE INDEX "Shipment_customer_id_idx" ON "Shipment"("customer_id");
CREATE INDEX "Shipment_source_invoice_id_idx" ON "Shipment"("source_invoice_id");

ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_source_invoice_id_customer_id_fkey"
  FOREIGN KEY ("source_invoice_id", "customer_id") REFERENCES "Invoice"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_bl_page_check"
  CHECK (
    ("bl_number" IS NULL AND "bl_page" IS NULL)
    OR ("bl_number" IS NOT NULL AND btrim("bl_number") <> '' AND "bl_page" >= 1)
  );
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_port_page_check"
  CHECK (
    ("port_of_discharge" IS NULL AND "port_page" IS NULL)
    OR ("port_of_discharge" IS NOT NULL AND btrim("port_of_discharge") <> '' AND "port_page" >= 1)
  );

CREATE TABLE "ContainerTrip" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "shipment_id" UUID NOT NULL,
    "container" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContainerTrip_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContainerTrip_id_customer_id_key" ON "ContainerTrip"("id", "customer_id");
CREATE UNIQUE INDEX "ContainerTrip_shipment_id_container_key" ON "ContainerTrip"("shipment_id", "container");
CREATE INDEX "ContainerTrip_customer_id_idx" ON "ContainerTrip"("customer_id");

ALTER TABLE "ContainerTrip" ADD CONSTRAINT "ContainerTrip_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerTrip" ADD CONSTRAINT "ContainerTrip_shipment_id_customer_id_fkey"
  FOREIGN KEY ("shipment_id", "customer_id") REFERENCES "Shipment"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ContainerTrip" ADD CONSTRAINT "ContainerTrip_container_check"
  CHECK (btrim("container") <> '');

CREATE TABLE "ChargeAllocation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "customer_id" UUID NOT NULL,
    "charge_line_id" UUID NOT NULL,
    "trip_id" UUID NOT NULL,
    "match" TEXT NOT NULL,
    "confirmed_by" TEXT,
    "confirmed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChargeAllocation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ChargeAllocation_id_customer_id_key" ON "ChargeAllocation"("id", "customer_id");
CREATE UNIQUE INDEX "ChargeAllocation_charge_line_id_key" ON "ChargeAllocation"("charge_line_id");
CREATE UNIQUE INDEX "ChargeAllocation_charge_line_id_customer_id_key" ON "ChargeAllocation"("charge_line_id", "customer_id");
CREATE INDEX "ChargeAllocation_customer_id_idx" ON "ChargeAllocation"("customer_id");
CREATE INDEX "ChargeAllocation_trip_id_idx" ON "ChargeAllocation"("trip_id");

ALTER TABLE "ChargeAllocation" ADD CONSTRAINT "ChargeAllocation_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ChargeAllocation" ADD CONSTRAINT "ChargeAllocation_charge_line_id_customer_id_fkey"
  FOREIGN KEY ("charge_line_id", "customer_id") REFERENCES "ChargeLine"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ChargeAllocation" ADD CONSTRAINT "ChargeAllocation_trip_id_customer_id_fkey"
  FOREIGN KEY ("trip_id", "customer_id") REFERENCES "ContainerTrip"("id", "customer_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "Biller", "Shipment", "ContainerTrip", "ChargeAllocation" TO dd_app;

ALTER TABLE "ChargeAllocation" ADD CONSTRAINT "ChargeAllocation_match_check"
  CHECK (
    ("match" = 'suggested' AND "confirmed_by" IS NULL AND "confirmed_at" IS NULL)
    OR ("match" = 'confirmed' AND "confirmed_by" IS NOT NULL AND "confirmed_at" IS NOT NULL)
  );
