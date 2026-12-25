CREATE TABLE IF NOT EXISTS "audit_chain_heads" (
  "chain_key" TEXT NOT NULL,
  "entry_hash" TEXT NOT NULL,
  CONSTRAINT "audit_chain_heads_pkey" PRIMARY KEY ("chain_key")
);

CREATE INDEX IF NOT EXISTS "audit_logs_organization_id_entry_hash_idx"
  ON "audit_logs"("organization_id", "entry_hash");

CREATE INDEX IF NOT EXISTS "audit_logs_null_org_entry_hash_idx"
  ON "audit_logs"("entry_hash")
  WHERE "organization_id" IS NULL;

CREATE INDEX IF NOT EXISTS "audit_logs_null_org_prev_hash_idx"
  ON "audit_logs"("prev_hash")
  WHERE "organization_id" IS NULL;

CREATE INDEX IF NOT EXISTS "record_links_active_from_idx"
  ON "record_links"("organization_id", "team_id", "from_record_id")
  WHERE "active_until" IS NULL;

INSERT INTO "audit_chain_heads" ("chain_key", "entry_hash")
SELECT DISTINCT ON (COALESCE(current.organization_id::text, 'auth:null'))
  COALESCE(current.organization_id::text, 'auth:null') AS chain_key,
  current.entry_hash
FROM "audit_logs" current
WHERE current.entry_hash IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "audit_logs" child
    WHERE child.organization_id IS NOT DISTINCT FROM current.organization_id
      AND child.prev_hash = current.entry_hash
  )
ORDER BY COALESCE(current.organization_id::text, 'auth:null'), current.created_at DESC
ON CONFLICT ("chain_key") DO UPDATE SET "entry_hash" = EXCLUDED."entry_hash";

CREATE OR REPLACE FUNCTION "maintain_audit_chain_head"() RETURNS trigger AS $$
BEGIN
  IF NEW.entry_hash IS NOT NULL THEN
    INSERT INTO "audit_chain_heads" ("chain_key", "entry_hash")
    VALUES (COALESCE(NEW.organization_id::text, 'auth:null'), NEW.entry_hash)
    ON CONFLICT ("chain_key") DO UPDATE SET "entry_hash" = EXCLUDED."entry_hash";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "audit_logs_maintain_chain_head" ON "audit_logs";
CREATE TRIGGER "audit_logs_maintain_chain_head"
  AFTER INSERT ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION "maintain_audit_chain_head"();
