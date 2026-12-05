-- F01 (docs/evidence/2026-11-19-workspace-permissions-gap-audit.md): a shared
-- workspace is created, renamed, archived (read-only), restored and retired
-- by the org's owners and admins. A retired workspace stays readable for a
-- grace period, then its content is purged.
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'active';
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS archived_at bigint;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS retired_at bigint;
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS purge_after bigint;
ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_state_check;
ALTER TABLE workspaces
    ADD CONSTRAINT workspaces_state_check
    CHECK ((state = 'active' AND retired_at IS NULL AND purge_after IS NULL)
        OR (state = 'archived' AND archived_at IS NOT NULL AND purge_after IS NULL)
        OR (state = 'retired' AND retired_at IS NOT NULL AND purge_after IS NOT NULL));
CREATE INDEX IF NOT EXISTS workspaces_purge_due
    ON workspaces (purge_after) WHERE state = 'retired';

-- The purge sweeper finds retired workspaces across organizations under this
-- setting, read only; each purge is an ordinary tenant-scoped transaction.
DROP POLICY IF EXISTS workspaces_purge_finder ON workspaces;
CREATE POLICY workspaces_purge_finder ON workspaces
    FOR SELECT
    USING (nullif(current_setting('app.workspace_purge_sweep', true), '') = 'find' AND state = 'retired');
