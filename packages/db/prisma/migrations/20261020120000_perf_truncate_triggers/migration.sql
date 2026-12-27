-- Statement-level AFTER TRUNCATE triggers keep teams.policy_revision and
-- teams.active_webhook_count consistent if maintenance operations ever truncate
-- policy_rules, policy_bindings, or webhooks while preserving teams.

CREATE OR REPLACE FUNCTION "bump_all_team_policy_revisions_truncate"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "policy_revision" = "policy_revision" + 1;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "policy_rules_bump_rev_trunc" ON "policy_rules";
CREATE TRIGGER "policy_rules_bump_rev_trunc"
  AFTER TRUNCATE ON "policy_rules"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_all_team_policy_revisions_truncate"();

DROP TRIGGER IF EXISTS "policy_bindings_bump_rev_trunc" ON "policy_bindings";
CREATE TRIGGER "policy_bindings_bump_rev_trunc"
  AFTER TRUNCATE ON "policy_bindings"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "bump_all_team_policy_revisions_truncate"();

CREATE OR REPLACE FUNCTION "reset_team_active_webhook_counts_truncate"() RETURNS trigger AS $$
BEGIN
  UPDATE "teams"
  SET "active_webhook_count" = 0
  WHERE "active_webhook_count" <> 0;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "webhooks_reset_active_count_trunc" ON "webhooks";
CREATE TRIGGER "webhooks_reset_active_count_trunc"
  AFTER TRUNCATE ON "webhooks"
  FOR EACH STATEMENT
  EXECUTE FUNCTION "reset_team_active_webhook_counts_truncate"();
