BEGIN;

-- Atomically reconcile teams.active_webhook_count after all row and truncate
-- triggers are active, closing the unlocked backfill window in 20261020110000
-- and any prior TRUNCATE drift.
LOCK TABLE "webhooks" IN SHARE ROW EXCLUSIVE MODE;

UPDATE "teams" t
SET "active_webhook_count" = COALESCE((
  SELECT count(*)::integer
  FROM "webhooks" w
  WHERE w."organization_id" = t."organization_id"
    AND w."team_id" = t."id"
    AND w."active" = true
), 0)
WHERE t."active_webhook_count" IS DISTINCT FROM COALESCE((
  SELECT count(*)::integer
  FROM "webhooks" w
  WHERE w."organization_id" = t."organization_id"
    AND w."team_id" = t."id"
    AND w."active" = true
), 0);

UPDATE "teams"
SET "policy_revision" = "policy_revision" + 1;
COMMIT;
