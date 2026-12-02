-- Team Files & Object Layer hardening (A07, A10, A11, A14, A19, F04, F09).
--
-- Every statement is idempotent: migrations re-run on every boot.

-- A11: fencing token incremented on each completion attempt and stale takeover,
-- preventing a slow earlier completion from reopening, aborting, or committing
-- after a newer attempt has taken over.
ALTER TABLE object_uploads
    ADD COLUMN IF NOT EXISTS completion_attempt bigint NOT NULL DEFAULT 0;

-- A10: deleting an unfinished upload (including one mid-completion) must queue
-- both its backend multipart upload AND its final storage key, in case parts
-- were already assembled before the cascade ran.
CREATE OR REPLACE FUNCTION object_uploads_track() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    was_open boolean := TG_OP <> 'INSERT' AND OLD.status IN ('open', 'completing');
    is_open  boolean := TG_OP <> 'DELETE' AND NEW.status IN ('open', 'completing');
BEGIN
    IF is_open AND NOT was_open AND object_counts_toward_quota(NEW.purpose) THEN
        PERFORM object_usage_increase(NEW.org_id, NEW.workspace_id, 0, 0, NEW.byte_length);
    ELSIF was_open AND NOT is_open AND object_counts_toward_quota(OLD.purpose) THEN
        PERFORM object_usage_decrease(OLD.org_id, OLD.workspace_id, 0, 0, OLD.byte_length);
    END IF;
    IF TG_OP = 'DELETE' AND was_open THEN
        PERFORM object_queue_reclaim(OLD.storage_key, OLD.storage_upload_id, object_clock_ms());
        PERFORM object_queue_reclaim(OLD.storage_key, NULL, object_clock_ms());
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END $$;

-- A07: keep original reservation path & precondition immutable on
-- `team_file_uploads` so idempotent reserve replays never fail with
-- `upload_mismatch` after a conflict override at commit time.
ALTER TABLE team_file_uploads
    ADD COLUMN IF NOT EXISTS committed_path text;

-- A14 / F04 / F09: workspace monotonic change sequence and per-entry stamp,
-- enabling cursor reconciliation across concurrent renames, idle refresh
-- short-circuiting, and folder-confirmation change detection.
ALTER TABLE team_file_entries
    ADD COLUMN IF NOT EXISTS change_seq bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS workspace_team_file_seq (
    org_id       text   NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id text   NOT NULL,
    seq          bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (org_id, workspace_id),
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

ALTER TABLE workspace_team_file_seq ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_team_file_seq FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_team_file_seq_tenant ON workspace_team_file_seq;
CREATE POLICY workspace_team_file_seq_tenant ON workspace_team_file_seq
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));
DROP POLICY IF EXISTS workspace_team_file_seq_maintenance ON workspace_team_file_seq;
CREATE POLICY workspace_team_file_seq_maintenance ON workspace_team_file_seq
    USING (nullif(current_setting('app.team_files_maintenance', true), '') = 'sweep')
    WITH CHECK (nullif(current_setting('app.team_files_maintenance', true), '') = 'sweep');

-- F04 / A14: C-collation live path index for ordered pagination & prefix scans,
-- and change_seq index for fast reconciliation / folder change checks.
CREATE INDEX IF NOT EXISTS team_file_entries_live_path_c
    ON team_file_entries (org_id, workspace_id, path_key COLLATE "C")
    WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS team_file_entries_change_seq
    ON team_file_entries (org_id, workspace_id, change_seq DESC)
    WHERE trashed_at IS NULL;

-- A19: idempotency key on token issuance so a retried issue request never
-- creates silent duplicate active tokens.
ALTER TABLE team_file_tokens
    ADD COLUMN IF NOT EXISTS idempotency_key text
    CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 200);
CREATE UNIQUE INDEX IF NOT EXISTS team_file_tokens_idempotency
    ON team_file_tokens (org_id, workspace_id, issued_by_user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
