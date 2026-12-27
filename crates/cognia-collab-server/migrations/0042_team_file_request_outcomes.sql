-- ADR-0262 §3 amendment: what became of a request for access to a team file.
--
-- An approval may give less than was asked for, or end, and the grant it made
-- can be changed later, so the request keeps what the decision gave. Requests
-- decided before this migration keep it empty: their grant says what is held
-- now, not what was given then.
--
-- A resource deleted for good takes the access to it along, whichever way it
-- goes (purge, empty trash, retention sweep, folder merge, workspace), and
-- closes what still waits for a decision about it. Every boot replays this file.
ALTER TABLE team_file_access_requests
    ADD COLUMN IF NOT EXISTS granted_permission text CHECK (granted_permission IN ('read', 'write')),
    ADD COLUMN IF NOT EXISTS granted_expires_at bigint;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'team_file_access_requests'::regclass
          AND conname = 'team_file_access_requests_status_check'
          AND pg_get_constraintdef(oid) LIKE '%closed%'
    ) THEN
        ALTER TABLE team_file_access_requests DROP CONSTRAINT IF EXISTS team_file_access_requests_status_check;
        ALTER TABLE team_file_access_requests ADD CONSTRAINT team_file_access_requests_status_check
            CHECK (status IN ('pending', 'approved', 'denied', 'closed'));
    END IF;
END $$;

-- A person's own requests across workspaces, and everybody's by age.
CREATE INDEX IF NOT EXISTS team_file_access_requests_requester
    ON team_file_access_requests (org_id, requester_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS team_file_access_requests_waiting
    ON team_file_access_requests (org_id, status, created_at);

CREATE OR REPLACE FUNCTION team_file_resource_forget() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE team_file_access_requests SET status = 'closed', updated_at = object_clock_ms()
        WHERE org_id = OLD.org_id AND workspace_id = OLD.workspace_id
          AND resource_kind = TG_ARGV[0] AND resource_id = OLD.id AND status = 'pending';
    DELETE FROM team_file_grants
        WHERE org_id = OLD.org_id AND workspace_id = OLD.workspace_id
          AND resource_kind = TG_ARGV[0] AND resource_id = OLD.id;
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS team_file_entries_forget ON team_file_entries;
CREATE TRIGGER team_file_entries_forget AFTER DELETE ON team_file_entries
    FOR EACH ROW EXECUTE FUNCTION team_file_resource_forget('entry');
DROP TRIGGER IF EXISTS team_file_folders_forget ON team_file_folders;
CREATE TRIGGER team_file_folders_forget AFTER DELETE ON team_file_folders
    FOR EACH ROW EXECUTE FUNCTION team_file_resource_forget('folder');

-- What was deleted before the triggers existed.
SELECT set_config('app.team_files_maintenance', 'sweep', true);
UPDATE team_file_access_requests r SET status = 'closed', updated_at = object_clock_ms()
WHERE r.status = 'pending' AND CASE r.resource_kind
    WHEN 'entry' THEN NOT EXISTS (SELECT 1 FROM team_file_entries e WHERE e.org_id = r.org_id AND e.id = r.resource_id)
    ELSE NOT EXISTS (SELECT 1 FROM team_file_folders f WHERE f.org_id = r.org_id AND f.id = r.resource_id) END;
DELETE FROM team_file_grants g
WHERE CASE g.resource_kind
    WHEN 'entry' THEN NOT EXISTS (SELECT 1 FROM team_file_entries e WHERE e.org_id = g.org_id AND e.id = g.resource_id)
    ELSE NOT EXISTS (SELECT 1 FROM team_file_folders f WHERE f.org_id = g.org_id AND f.id = g.resource_id) END;
SELECT set_config('app.team_files_maintenance', '', true);
