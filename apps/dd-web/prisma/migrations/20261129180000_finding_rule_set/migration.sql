-- Rule set is recorded on new findings. Older rows stay null and are not rewritten.
ALTER TABLE "Finding" ADD COLUMN "rule_set" TEXT;
