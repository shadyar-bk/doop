-- Two servers can start from the same journal entry. A retry must leave saved counts alone.
-- No default or backfill: older servers can keep inserting versions during rollout or rollback.
ALTER TABLE "frame_versions" ADD COLUMN IF NOT EXISTS "html_length" integer;
