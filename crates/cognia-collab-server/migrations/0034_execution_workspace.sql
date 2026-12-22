-- Existing runs have no trustworthy workspace attribution. They stay private.
ALTER TABLE org_capacity_reservations ADD COLUMN IF NOT EXISTS workspace_id TEXT;

-- A cancellation can arrive before a delayed commit request. Retain its
-- exact identity even when there was no partition or permit yet.
CREATE TABLE IF NOT EXISTS execution_cancellations (
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    host_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    cancelled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, owner_id, operation_id)
);
ALTER TABLE execution_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_cancellations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON execution_cancellations;
CREATE POLICY tenant_isolation ON execution_cancellations
    USING (org_id = nullif(current_setting('app.tenant_id', true), ''))
    WITH CHECK (org_id = nullif(current_setting('app.tenant_id', true), ''));
