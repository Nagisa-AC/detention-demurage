-- A client-supplied creating_txid would let a later transaction insert terms.
-- The insert trigger stores the transaction that actually created the version.

CREATE FUNCTION contract_version_insert_txid() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.creating_txid := txid_current();
  RETURN NEW;
END;
$$;

CREATE TRIGGER contract_version_insert_txid
  BEFORE INSERT ON "ContractVersion"
  FOR EACH ROW EXECUTE FUNCTION contract_version_insert_txid();
