-- ADR-0262 §2–§3, §6: team files.
--
-- A workspace's team files are paths with immutable versions. Folders are not
-- stored: they are the prefixes of live paths, so an empty folder does not
-- exist and a folder move rewrites every path under it in one transaction.
--
-- `team_file_entries` is one path. `path` keeps the case the uploader gave
-- (NFC); `path_key` is its lowercase form, and two live entries may not share
-- one, so paths that differ only in case cannot coexist (Windows and macOS
-- would fold them into one file). A trashed entry keeps its path and gives up
-- the uniqueness claim until it is restored.
--
-- `team_file_versions` points every version at one object of the object
-- layer (migration 0021). Deleting the last version that names an object
-- deletes the object, whose own trigger queues the bytes for the reaper and
-- lowers the workspace's usage. `team_file_pins` keeps a version a run input
-- names: the foreign key refuses to delete a pinned version, so neither
-- retention nor a purge can take it.
--
-- `team_file_tokens` are access tokens for CI and Runners: one workspace,
-- read or read-write, always expiring. Only the SHA-256 of the secret is kept.
-- What a token may do is re-derived from its issuer's current role on every
-- request, so a token stops working when its issuer leaves the workspace.
--
-- Every statement is idempotent: migrations re-run on every boot.

CREATE TABLE IF NOT EXISTS team_file_entries (
    id                 text    PRIMARY KEY,
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    path               text    NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
    path_key           text    NOT NULL CHECK (octet_length(path_key) BETWEEN 1 AND 4096),
    current_version_id text    NOT NULL,
    -- Bumped by every change to the entry (new version, move, trash,
    -- restore); metadata writes name the revision they read.
    revision           bigint  NOT NULL CHECK (revision >= 1),
    trashed_at         bigint,
    trashed_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    created_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    updated_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    created_at         bigint  NOT NULL,
    updated_at         bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS team_file_entries_live_path
    ON team_file_entries (org_id, workspace_id, path_key) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS team_file_entries_prefix
    ON team_file_entries (org_id, workspace_id, path_key text_pattern_ops) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS team_file_entries_trash
    ON team_file_entries (trashed_at) WHERE trashed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS team_file_versions (
    id                  text    PRIMARY KEY,
    org_id              text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id        text    NOT NULL,
    entry_id            text    NOT NULL REFERENCES team_file_entries(id) ON DELETE CASCADE,
    -- The entry's revision this version made: versions order by it, never
    -- by the clock, so two in one millisecond still have a newest.
    entry_revision      bigint  NOT NULL CHECK (entry_revision >= 1),
    -- NO ACTION: an object is never deleted from under a version. A promoted
    -- version shares its source's object.
    object_id           text    NOT NULL REFERENCES objects(id),
    byte_length         bigint  NOT NULL CHECK (byte_length >= 0),
    sha256              text    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    media_type          text    NOT NULL,
    uploaded_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    upload_method       text    NOT NULL CHECK (upload_method IN ('person', 'agent', 'token')),
    token_id            text,
    source_host_id      text    CHECK (source_host_id IS NULL OR char_length(source_host_id) <= 200),
    source_session_id   text    CHECK (source_session_id IS NULL OR char_length(source_session_id) <= 200),
    source_run_id       text    CHECK (source_run_id IS NULL OR char_length(source_run_id) <= 200),
    -- The version a promote copied, for history.
    promoted_from_version_id text,
    created_at          bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS team_file_versions_entry ON team_file_versions (entry_id, entry_revision DESC);
CREATE INDEX IF NOT EXISTS team_file_versions_object ON team_file_versions (object_id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'team_file_entries_current_version_fk'
    ) THEN
        ALTER TABLE team_file_entries
            ADD CONSTRAINT team_file_entries_current_version_fk
            FOREIGN KEY (current_version_id) REFERENCES team_file_versions(id)
            DEFERRABLE INITIALLY DEFERRED;
    END IF;
END $$;

-- The last version naming an object takes the object with it.
CREATE OR REPLACE FUNCTION team_file_versions_release() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM team_file_versions WHERE object_id = OLD.object_id) THEN
        DELETE FROM objects WHERE id = OLD.object_id;
    END IF;
    RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS team_file_versions_release ON team_file_versions;
CREATE TRIGGER team_file_versions_release AFTER DELETE ON team_file_versions
    FOR EACH ROW EXECUTE FUNCTION team_file_versions_release();

CREATE TABLE IF NOT EXISTS team_file_pins (
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    -- NO ACTION: a pinned version cannot be deleted.
    version_id         text    NOT NULL REFERENCES team_file_versions(id),
    holder_kind        text    NOT NULL CHECK (holder_kind IN ('run')),
    holder_id          text    NOT NULL CHECK (char_length(holder_id) BETWEEN 1 AND 200),
    created_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    created_at         bigint  NOT NULL,
    PRIMARY KEY (version_id, holder_kind, holder_id),
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

-- Upload intents: the path and precondition an object-layer upload will be
-- committed under, so completing it needs nothing the client could change.
CREATE TABLE IF NOT EXISTS team_file_uploads (
    upload_id           text    PRIMARY KEY REFERENCES object_uploads(id) ON DELETE CASCADE,
    org_id              text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id        text    NOT NULL,
    path                text    NOT NULL,
    path_key            text    NOT NULL,
    base_version_id     text,
    must_not_exist      boolean NOT NULL,
    force               boolean NOT NULL,
    upload_method       text    NOT NULL CHECK (upload_method IN ('person', 'agent', 'token')),
    token_id            text,
    source_host_id      text,
    source_session_id   text,
    source_run_id       text,
    created_by_user_id  text    NOT NULL REFERENCES users(id),
    committed_version_id text,
    created_at          bigint  NOT NULL,
    updated_at          bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workspace_team_file_settings (
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    -- NULL: the deployment's default quota.
    quota_bytes        bigint  CHECK (quota_bytes IS NULL OR quota_bytes >= 0),
    retention_mode     text    NOT NULL CHECK (retention_mode IN ('versions', 'days', 'all')),
    retention_value    bigint  CHECK (retention_value IS NULL OR retention_value >= 1),
    revision           bigint  NOT NULL CHECK (revision >= 1),
    updated_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    updated_at         bigint  NOT NULL,
    PRIMARY KEY (org_id, workspace_id),
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS team_file_tokens (
    id                 text    PRIMARY KEY,
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    issued_by_user_id  text    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name               text    NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    scope              text    NOT NULL CHECK (scope IN ('read', 'read_write')),
    token_hash         text    NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at         bigint  NOT NULL,
    revoked_at         bigint,
    revoked_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    last_used_at       bigint,
    created_at         bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS team_file_tokens_workspace ON team_file_tokens (org_id, workspace_id, created_at DESC);

-- The org's file-sharing policy governs team files too (ADR-0262 §3):
-- whether they are on, and an org cap on one file under the deployment's.
ALTER TABLE org_file_sharing_policies
    ADD COLUMN IF NOT EXISTS allow_team_files boolean NOT NULL DEFAULT true;
ALTER TABLE org_file_sharing_policies
    ADD COLUMN IF NOT EXISTS max_team_file_bytes bigint
    CHECK (max_team_file_bytes IS NULL OR max_team_file_bytes > 0);

-- Tenant isolation, plus the sweeper's door: a transaction that sets
-- app.team_files_maintenance = 'sweep' may read and write these tables in
-- every organization (and sets app.object_maintenance for the objects its
-- deletions release).
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'team_file_entries', 'team_file_versions', 'team_file_pins', 'team_file_uploads',
    'workspace_team_file_settings', 'team_file_tokens'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', table_name || '_tenant', table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      table_name || '_tenant', table_name
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', table_name || '_maintenance', table_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (nullif(current_setting(''app.team_files_maintenance'', true), '''') = ''sweep'') WITH CHECK (nullif(current_setting(''app.team_files_maintenance'', true), '''') = ''sweep'')',
      table_name || '_maintenance', table_name
    );
  END LOOP;
END $$;
