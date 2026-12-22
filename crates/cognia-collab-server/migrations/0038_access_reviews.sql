-- Standing without an end is put to somebody again once nobody has decided
-- about it for the organization's period. No row here is the review switched
-- off. Nothing in this file ever takes standing away.
CREATE TABLE IF NOT EXISTS access_review_policies (
  org_id text PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  days int NOT NULL CHECK (days IN (90, 180, 365))
);
ALTER TABLE access_review_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_review_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS access_review_tenant ON access_review_policies;
CREATE POLICY access_review_tenant ON access_review_policies
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- The notice sweeper finds the organizations that review, read only.
DROP POLICY IF EXISTS access_review_finder ON access_review_policies;
CREATE POLICY access_review_finder ON access_review_policies FOR SELECT
  USING (nullif(current_setting('app.access_review_sweep', true), '') = 'find');

-- When somebody last decided about this standing: a role or an end changed,
-- or it was reviewed and kept (then `reviewed_by_user_id` says by whom).
-- NULL is not since `created_at`.
ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS decided_at bigint;
ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS reviewed_by_user_id text REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE workspace_memberships ADD COLUMN IF NOT EXISTS decided_at bigint;
ALTER TABLE workspace_memberships ADD COLUMN IF NOT EXISTS reviewed_by_user_id text REFERENCES users(id) ON DELETE SET NULL;

-- Every writer of a role or an end restarts the period here, so none can
-- leave an earlier review standing for something it never looked at.
CREATE OR REPLACE FUNCTION membership_decided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.decided_at := NEW.updated_at;
  NEW.reviewed_by_user_id := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS org_memberships_decided ON org_memberships;
CREATE TRIGGER org_memberships_decided BEFORE UPDATE ON org_memberships
  FOR EACH ROW WHEN (NEW.role IS DISTINCT FROM OLD.role)
  EXECUTE FUNCTION membership_decided();
DROP TRIGGER IF EXISTS workspace_memberships_decided ON workspace_memberships;
CREATE TRIGGER workspace_memberships_decided BEFORE UPDATE ON workspace_memberships
  FOR EACH ROW WHEN (NEW.role IS DISTINCT FROM OLD.role OR NEW.expires_at IS DISTINCT FROM OLD.expires_at)
  EXECUTE FUNCTION membership_decided();

-- The one statement of every kind since 0037: 0031 is skipped at boot once
-- 0037's table exists.
ALTER TABLE collab_notifications DROP CONSTRAINT IF EXISTS collab_notifications_kind_check;
ALTER TABLE collab_notifications ADD CONSTRAINT collab_notifications_kind_check
  CHECK (kind IN ('issue.assigned', 'issue.mentioned', 'chat.approval_requested',
                  'chat.invited', 'chat.break_glass_read', 'workspace.seat_expiring',
                  'workspace.access_requested', 'workspace.access_decided',
                  'workspace.access_review_due'));
