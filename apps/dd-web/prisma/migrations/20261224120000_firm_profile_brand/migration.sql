-- Report letterhead: replace the seed firm profile's placeholders.
--
-- The firm profile (FirmProfileVersion, edited on the staff Firm page) is where every report reads its
-- letterhead, reply-to, signer and title. Version 1 was seeded with placeholders: "Tidemark Recovery",
-- disputes@tidemark.example and "Principal". Reports built from it printed the .example address.
--
-- This appends one version, only if the latest version still holds a seed value, and changes only the
-- fields that still hold one: the name becomes "Tidemark", the reply-to the sample audit sender
-- audits@tidemarkaudit.com, and the title "Founder". City and signer name are copied as they are. A profile
-- that staff already changed on the Firm page is left alone. The table stays append-only; nothing is updated.
--
-- Rollout, by hand: apply this migration, then merge, then deploy the worker. No step depends on another:
-- an old worker builds from the new version without trouble, and the new worker refuses only a report
-- whose firm version still has a placeholder reply-to (an export queued before the migration, or one
-- queued while the latest version is the seed). Build that report again after the migration.

INSERT INTO "FirmProfileVersion" (version, firm_name, city_state, reply_to, signer_name, signer_title, created_by)
SELECT
  f.version + 1,
  CASE WHEN f.firm_name = 'Tidemark Recovery' THEN 'Tidemark' ELSE f.firm_name END,
  f.city_state,
  CASE WHEN f.reply_to = 'disputes@tidemark.example' THEN 'audits@tidemarkaudit.com' ELSE f.reply_to END,
  f.signer_name,
  CASE WHEN f.signer_title = 'Principal' THEN 'Founder' ELSE f.signer_title END,
  'migration 20261224120000_firm_profile_brand'
FROM "FirmProfileVersion" f
WHERE f.version = (SELECT MAX(version) FROM "FirmProfileVersion")
  AND (f.firm_name = 'Tidemark Recovery' OR f.reply_to = 'disputes@tidemark.example' OR f.signer_title = 'Principal');
