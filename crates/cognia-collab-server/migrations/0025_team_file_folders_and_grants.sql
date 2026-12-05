-- ADR-0262 Amendment (2026-12-02): Persistent folders (F09), restricted folder
-- ACLs, direct recipient share grants, access requests (F11b), grant-based
-- "Shared with me" inbox (F10b), and cross-folder/org search indexes (F10a).
--
-- Every statement is idempotent: migrations re-run on every boot.

CREATE TABLE IF NOT EXISTS team_file_folders (
    id                 text    PRIMARY KEY,
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    parent_folder_id   text    REFERENCES team_file_folders(id) ON DELETE SET NULL,
    name               text    NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 255),
    path               text    NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
    path_key           text    NOT NULL CHECK (octet_length(path_key) BETWEEN 1 AND 4096),
    revision           bigint  NOT NULL DEFAULT 1 CHECK (revision >= 1),
    restricted         boolean NOT NULL DEFAULT false,
    trashed_at         bigint,
    trashed_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    trash_batch_id     text,
    created_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    updated_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    created_at         bigint  NOT NULL,
    updated_at         bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS team_file_folders_live_path
    ON team_file_folders (org_id, workspace_id, path_key)
    WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_folders_live_parent
    ON team_file_folders (org_id, workspace_id, parent_folder_id, path_key COLLATE "C")
    WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_folders_prefix
    ON team_file_folders (org_id, workspace_id, path_key text_pattern_ops)
    WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_folders_trash
    ON team_file_folders (org_id, workspace_id, trashed_at)
    WHERE trashed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS team_file_folders_trash_batch
    ON team_file_folders (org_id, workspace_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;

-- Link entries to their immediate persistent parent folder and optional
-- folder-trash batch for atomic whole-folder restore.
ALTER TABLE team_file_entries
    ADD COLUMN IF NOT EXISTS folder_id text REFERENCES team_file_folders(id) ON DELETE SET NULL;

ALTER TABLE team_file_entries
    ADD COLUMN IF NOT EXISTS trash_batch_id text;

CREATE INDEX IF NOT EXISTS team_file_entries_live_folder
    ON team_file_entries (org_id, workspace_id, folder_id, path_key COLLATE "C")
    WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_entries_trash_batch
    ON team_file_entries (org_id, workspace_id, trash_batch_id)
    WHERE trash_batch_id IS NOT NULL;

-- Idempotent backfill: synthesize persistent folder rows for every ancestor
-- prefix of existing live entries, outermost-first, then populate folder_id.
DO $$
DECLARE
    rec record;
    segs text[];
    i integer;
    cur_path text;
    cur_key text;
    parent_id text;
    -- Not `folder_id`: PL/pgSQL would read the column name in the
    -- queries below as this variable and refuse them as ambiguous.
    found_folder_id text;
    seg_name text;
BEGIN
    FOR rec IN
        SELECT org_id, workspace_id, path, created_by_user_id, created_at, updated_at
        FROM team_file_entries
        WHERE trashed_at IS NULL AND folder_id IS NULL AND strpos(path, '/') > 0
        ORDER BY org_id, workspace_id, path_key COLLATE "C"
    LOOP
        segs := string_to_array(rec.path, '/');
        parent_id := NULL;
        cur_path := '';
        FOR i IN 1..(array_length(segs, 1) - 1) LOOP
            seg_name := segs[i];
            cur_path := CASE WHEN i = 1 THEN seg_name ELSE cur_path || '/' || seg_name END;
            cur_key := lower(cur_path);
            SELECT id INTO found_folder_id
            FROM team_file_folders
            WHERE org_id = rec.org_id
              AND workspace_id = rec.workspace_id
              AND path_key = cur_key
              AND trashed_at IS NULL
            LIMIT 1;
            IF found_folder_id IS NULL THEN
                found_folder_id := 'tff_' || md5(rec.org_id || ':' || rec.workspace_id || ':' || cur_key);
                INSERT INTO team_file_folders (
                    id, org_id, workspace_id, parent_folder_id, name, path, path_key,
                    revision, restricted, created_by_user_id, updated_by_user_id,
                    created_at, updated_at
                ) VALUES (
                    found_folder_id, rec.org_id, rec.workspace_id, parent_id, seg_name,
                    cur_path, cur_key, 1, false, rec.created_by_user_id,
                    rec.created_by_user_id, rec.created_at, rec.updated_at
                )
                ON CONFLICT (id) DO NOTHING;
            END IF;
            parent_id := found_folder_id;
        END LOOP;
    END LOOP;

    UPDATE team_file_entries e
    SET folder_id = f.id
    FROM team_file_folders f
    WHERE e.trashed_at IS NULL
      AND e.folder_id IS NULL
      AND strpos(e.path_key, '/') > 0
      AND f.org_id = e.org_id
      AND f.workspace_id = e.workspace_id
      AND f.trashed_at IS NULL
      AND f.path_key = regexp_replace(e.path_key, '/[^/]+$', '');
END $$;

-- Explicit recipient share grants on entries or persistent folders (F11b/F10b).
CREATE TABLE IF NOT EXISTS team_file_grants (
    id                 text   PRIMARY KEY,
    org_id             text   NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text   NOT NULL,
    resource_kind      text   NOT NULL CHECK (resource_kind IN ('folder', 'entry')),
    resource_id        text   NOT NULL,
    grantee_user_id    text   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission         text   NOT NULL CHECK (permission IN ('read', 'write')),
    granted_by_user_id text   REFERENCES users(id) ON DELETE SET NULL,
    granted_at         bigint NOT NULL,
    expires_at         bigint,
    revoked_at         bigint,
    revoked_by_user_id text   REFERENCES users(id) ON DELETE SET NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS team_file_grants_active_unique
    ON team_file_grants (org_id, workspace_id, resource_kind, resource_id, grantee_user_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_grants_grantee
    ON team_file_grants (org_id, grantee_user_id, granted_at DESC)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS team_file_grants_resource
    ON team_file_grants (org_id, workspace_id, resource_kind, resource_id)
    WHERE revoked_at IS NULL;

-- Access requests for restricted folders or unshared resources (F11b).
CREATE TABLE IF NOT EXISTS team_file_access_requests (
    id                   text   PRIMARY KEY,
    org_id               text   NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id         text   NOT NULL,
    resource_kind        text   NOT NULL CHECK (resource_kind IN ('folder', 'entry')),
    resource_id          text   NOT NULL,
    requester_user_id    text   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    requested_permission text   NOT NULL CHECK (requested_permission IN ('read', 'write')),
    reason               text   NOT NULL DEFAULT '' CHECK (char_length(reason) <= 500),
    status               text   NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    reviewed_by_user_id  text   REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at          bigint,
    review_note          text   CHECK (review_note IS NULL OR char_length(review_note) <= 500),
    grant_id             text   REFERENCES team_file_grants(id) ON DELETE SET NULL,
    created_at           bigint NOT NULL,
    updated_at           bigint NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS team_file_access_requests_pending
    ON team_file_access_requests (org_id, workspace_id, resource_kind, resource_id, requester_user_id)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS team_file_access_requests_workspace
    ON team_file_access_requests (org_id, workspace_id, status, created_at DESC);

-- Enable and force tenant + sweeper RLS on all three new tables.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'team_file_folders', 'team_file_grants', 'team_file_access_requests'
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
