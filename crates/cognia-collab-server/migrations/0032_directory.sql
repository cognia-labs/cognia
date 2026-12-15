-- Directory resources and the last applied group ownership are committed
-- with the memberships. A version mismatch restarts from a fresh read.
CREATE TABLE IF NOT EXISTS collab_directories (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0,
  resources jsonb NOT NULL DEFAULT '{}'
);
ALTER TABLE collab_directories ENABLE ROW LEVEL SECURITY;
ALTER TABLE collab_directories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS directory_tenant ON collab_directories;
CREATE POLICY directory_tenant ON collab_directories
  USING (org_id = current_setting('app.tenant_id',true))
  WITH CHECK (org_id = current_setting('app.tenant_id',true));
