-- Someone without a seat asks a shared workspace's managers for one. The
-- request is answered once: an approval commits with the seat it grants.
CREATE TABLE IF NOT EXISTS workspace_access_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  requester_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_role text NOT NULL CHECK (requested_role IN ('viewer', 'member')),
  note text CHECK (char_length(note) <= 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'withdrawn')),
  decided_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  decision_reason text,
  granted_role text CHECK (granted_role IN ('maintainer', 'member', 'viewer')),
  granted_expires_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_access_requests_one_pending
  ON workspace_access_requests (org_id, workspace_id, requester_user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS workspace_access_requests_requester
  ON workspace_access_requests (org_id, requester_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS workspace_access_requests_workspace
  ON workspace_access_requests (org_id, workspace_id, status, created_at DESC);
ALTER TABLE workspace_access_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_access_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS access_request_tenant ON workspace_access_requests;
CREATE POLICY access_request_tenant ON workspace_access_requests
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 0031 is skipped at boot once this table exists, so the wider list stays.
ALTER TABLE collab_notifications DROP CONSTRAINT IF EXISTS collab_notifications_kind_check;
ALTER TABLE collab_notifications ADD CONSTRAINT collab_notifications_kind_check
  CHECK (kind IN ('issue.assigned', 'issue.mentioned', 'chat.approval_requested',
                  'chat.invited', 'chat.break_glass_read', 'workspace.seat_expiring',
                  'workspace.access_requested', 'workspace.access_decided'));
