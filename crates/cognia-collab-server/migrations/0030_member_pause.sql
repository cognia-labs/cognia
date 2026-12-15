-- Preserve the membership and its workspace seats (including expiry) for
-- management and historical attribution. An owner must transfer first.
ALTER TABLE org_memberships ADD COLUMN IF NOT EXISTS paused_at bigint;
ALTER TABLE org_memberships DROP CONSTRAINT IF EXISTS org_membership_owner_active;
ALTER TABLE org_memberships ADD CONSTRAINT org_membership_owner_active
    CHECK (paused_at IS NULL OR role <> 'owner');

-- Read as the caller so tenant and account-subject row policies still apply.
-- A guest without an org row is active. The sweeper keeps reading raw seats.
CREATE OR REPLACE VIEW unpaused_workspace_memberships WITH (security_invoker = true) AS
SELECT w.org_id, w.workspace_id, w.user_id, w.role, w.expires_at
  FROM workspace_memberships w
 WHERE NOT EXISTS (
     SELECT 1 FROM org_memberships o WHERE o.org_id = w.org_id
       AND o.user_id = w.user_id AND o.paused_at IS NOT NULL
 );
