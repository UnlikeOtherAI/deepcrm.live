-- Add trigger-maintained policy_revision and active_webhook_count to teams,
-- leaving policy_version untouched for migration-seed semantics.
ALTER TABLE "teams"
  ADD COLUMN IF NOT EXISTS "policy_revision" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "active_webhook_count" INTEGER NOT NULL DEFAULT 0;

UPDATE "teams" t
SET "active_webhook_count" = COALESCE((
  SELECT count(*)::integer
  FROM "webhooks" w
  WHERE w."team_id" = t."id"
    AND w."active" = true
), 0);

-- Statement-level triggers on policy_rules bump teams.policy_revision once per
-- statement per affected team (avoiding per-row dead tuples during seeding).
CREATE OR REPLACE FUNCTION "bump_team_policy_revision_rules_ins"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (SELECT DISTINCT "team_id" FROM new_rows);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "bump_team_policy_revision_rules_upd"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (
    SELECT "team_id" FROM new_rows
    UNION
    SELECT "team_id" FROM old_rows
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "bump_team_policy_revision_rules_del"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (SELECT DISTINCT "team_id" FROM old_rows);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "policy_rules_bump_rev_ins" ON "policy_rules";
CREATE TRIGGER "policy_rules_bump_rev_ins"
  AFTER INSERT ON "policy_rules"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_rules_ins"();

DROP TRIGGER IF EXISTS "policy_rules_bump_rev_upd" ON "policy_rules";
CREATE TRIGGER "policy_rules_bump_rev_upd"
  AFTER UPDATE ON "policy_rules"
  REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_rules_upd"();

DROP TRIGGER IF EXISTS "policy_rules_bump_rev_del" ON "policy_rules";
CREATE TRIGGER "policy_rules_bump_rev_del"
  AFTER DELETE ON "policy_rules"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_rules_del"();

-- Statement-level triggers on policy_bindings bump teams.policy_revision for
-- any direct binding mutation.
CREATE OR REPLACE FUNCTION "bump_team_policy_revision_bindings_ins"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (
    SELECT DISTINCT pr."team_id"
    FROM new_rows nr
    JOIN "policy_rules" pr ON pr."id" = nr."policy_rule_id"
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "bump_team_policy_revision_bindings_upd"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (
    SELECT DISTINCT pr."team_id"
    FROM (
      SELECT "policy_rule_id" FROM new_rows
      UNION
      SELECT "policy_rule_id" FROM old_rows
    ) affected
    JOIN "policy_rules" pr ON pr."id" = affected."policy_rule_id"
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "bump_team_policy_revision_bindings_del"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1
  WHERE "id" IN (
    SELECT DISTINCT pr."team_id"
    FROM old_rows o
    JOIN "policy_rules" pr ON pr."id" = o."policy_rule_id"
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "policy_bindings_bump_rev_ins" ON "policy_bindings";
CREATE TRIGGER "policy_bindings_bump_rev_ins"
  AFTER INSERT ON "policy_bindings"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_bindings_ins"();

DROP TRIGGER IF EXISTS "policy_bindings_bump_rev_upd" ON "policy_bindings";
CREATE TRIGGER "policy_bindings_bump_rev_upd"
  AFTER UPDATE ON "policy_bindings"
  REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_bindings_upd"();

DROP TRIGGER IF EXISTS "policy_bindings_bump_rev_del" ON "policy_bindings";
CREATE TRIGGER "policy_bindings_bump_rev_del"
  AFTER DELETE ON "policy_bindings"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_team_policy_revision_bindings_del"();

-- Maintain teams.active_webhook_count across webhook inserts, updates, deletes.
CREATE OR REPLACE FUNCTION "maintain_team_active_webhook_count"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."active" THEN
      UPDATE "teams"
      SET "active_webhook_count" = "active_webhook_count" + 1
      WHERE "id" = NEW."team_id";
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD."active" THEN
      UPDATE "teams"
      SET "active_webhook_count" = GREATEST(0, "active_webhook_count" - 1)
      WHERE "id" = OLD."team_id";
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD."team_id" = NEW."team_id" THEN
      IF OLD."active" IS DISTINCT FROM NEW."active" THEN
        UPDATE "teams"
        SET "active_webhook_count" = CASE
          WHEN NEW."active" THEN "active_webhook_count" + 1
          ELSE GREATEST(0, "active_webhook_count" - 1)
        END
        WHERE "id" = NEW."team_id";
      END IF;
    ELSE
      IF OLD."active" THEN
        UPDATE "teams"
        SET "active_webhook_count" = GREATEST(0, "active_webhook_count" - 1)
        WHERE "id" = OLD."team_id";
      END IF;
      IF NEW."active" THEN
        UPDATE "teams"
        SET "active_webhook_count" = "active_webhook_count" + 1
        WHERE "id" = NEW."team_id";
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "webhooks_maintain_active_count" ON "webhooks";
CREATE TRIGGER "webhooks_maintain_active_count"
  AFTER INSERT OR UPDATE OR DELETE ON "webhooks"
  FOR EACH ROW
  EXECUTE FUNCTION "maintain_team_active_webhook_count"();

-- Partial and covering indexes for queue claiming, reverse active links,
-- active webhook resume probes, and file listings.
CREATE INDEX IF NOT EXISTS "queue_jobs_claim_queued_idx"
  ON "queue_jobs"("priority" DESC, "visible_at" ASC, "created_at" ASC, "id" ASC)
  WHERE "status" = 'queued';

CREATE INDEX IF NOT EXISTS "queue_jobs_claim_running_idx"
  ON "queue_jobs"("locked_at" ASC, "priority" DESC, "created_at" ASC, "id" ASC)
  WHERE "status" = 'running';

CREATE INDEX IF NOT EXISTS "record_links_active_to_idx"
  ON "record_links"("organization_id", "team_id", "to_record_id")
  WHERE "active_until" IS NULL;

CREATE INDEX IF NOT EXISTS "webhooks_active_sub_idx"
  ON "webhooks"("organization_id", "team_id", "subscribing_uoa_user_id")
  WHERE "active" = true;

CREATE INDEX IF NOT EXISTS "file_links_tenant_created_idx"
  ON "file_links"("organization_id", "team_id", "created_at" DESC, "id" DESC);
