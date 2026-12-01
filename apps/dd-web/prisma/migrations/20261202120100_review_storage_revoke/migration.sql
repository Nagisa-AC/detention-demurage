-- Apply this only after the worker and the web app from this pull are deployed.
-- Confirm the worker calls store_extraction before applying it: upload one document
-- and check that the new invoice has a ChargeLineOrigin or ElementValueOrigin row.
-- store_extraction writes those rows. A direct insert does not.
-- Until this migration, dd_app can still insert and update the review tables, so an
-- old worker keeps uploading.

REVOKE INSERT, UPDATE ON TABLE "ChargeLine" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "ElementValue" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "ChargeLineOrigin" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "ElementValueOrigin" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "ChargeLineVersion" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "ElementValueVersion" FROM dd_app;
REVOKE INSERT, UPDATE ON TABLE "Invoice" FROM dd_app;
GRANT UPDATE ("biller_id") ON TABLE "Invoice" TO dd_app;
