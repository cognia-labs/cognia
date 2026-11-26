-- ADR-0262 §4: one object layer for shared-chat attachments, Host
-- file-request results and team-file versions.
--
-- `objects` holds each finished, verified object once: its storage key,
-- length, SHA-256 and media type. Holders (an attachment, a file request, a
-- team-file version) point at it and mark it `referenced` in their own
-- transaction. `object_uploads` and `object_upload_parts` track part-by-part
-- uploads before an object exists.
--
-- Storage keys are never reused: every object gets a fresh key. Bytes are
-- deleted through `object_reclaims`, a queue the reaper drains. Deleting an
-- object row (directly, or by cascade from its org, workspace or holder)
-- queues its key, so no deletion path can forget the bytes.

CREATE TABLE IF NOT EXISTS objects (
    id                 text    PRIMARY KEY,
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    purpose            text    NOT NULL CHECK (purpose IN ('chat_attachment', 'file_request', 'team_file')),
    storage_key        text    NOT NULL UNIQUE,
    byte_length        bigint  NOT NULL CHECK (byte_length >= 0),
    sha256             text    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    media_type         text    NOT NULL,
    -- stored: written and verified, held by nobody yet; collected once it is
    -- older than the orphan grace. referenced: a holder committed it.
    status             text    NOT NULL CHECK (status IN ('stored', 'referenced')),
    created_by_user_id text    REFERENCES users(id) ON DELETE SET NULL,
    -- Set for holders whose records expire (file-request bytes): past it the
    -- reaper deletes the object whatever its status.
    expires_at         bigint,
    created_at         bigint  NOT NULL,
    updated_at         bigint  NOT NULL,
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS objects_orphans ON objects (created_at) WHERE status = 'stored';
CREATE INDEX IF NOT EXISTS objects_expiring ON objects (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS objects_workspace ON objects (org_id, workspace_id, purpose);

CREATE TABLE IF NOT EXISTS object_uploads (
    id                 text    PRIMARY KEY,
    org_id             text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id       text    NOT NULL,
    purpose            text    NOT NULL CHECK (purpose IN ('chat_attachment', 'file_request', 'team_file')),
    created_by_user_id text    NOT NULL REFERENCES users(id),
    -- The caller's key for "this upload": the same key and parameters return
    -- the same upload, the same key with other parameters is a conflict.
    idempotency_key    text    NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    storage_key        text    NOT NULL UNIQUE,
    -- The backend's id for the open multipart upload.
    storage_upload_id  text    NOT NULL,
    byte_length        bigint  NOT NULL CHECK (byte_length >= 0),
    sha256             text    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    media_type         text    NOT NULL,
    part_size          bigint  NOT NULL CHECK (part_size > 0),
    status             text    NOT NULL CHECK (status IN ('open', 'completing', 'completed', 'aborted', 'expired')),
    object_id          text    REFERENCES objects(id) ON DELETE SET NULL,
    expires_at         bigint  NOT NULL,
    created_at         bigint  NOT NULL,
    updated_at         bigint  NOT NULL,
    UNIQUE (org_id, created_by_user_id, idempotency_key),
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS object_uploads_unfinished ON object_uploads (updated_at)
    WHERE status IN ('open', 'completing');
CREATE INDEX IF NOT EXISTS object_uploads_person ON object_uploads (org_id, created_by_user_id)
    WHERE status IN ('open', 'completing');

CREATE TABLE IF NOT EXISTS object_upload_parts (
    upload_id    text    NOT NULL REFERENCES object_uploads(id) ON DELETE CASCADE,
    org_id       text    NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    part_number  integer NOT NULL CHECK (part_number >= 1),
    byte_length  bigint  NOT NULL CHECK (byte_length >= 0),
    sha256       text    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- The backend's id for the part (an S3 ETag), needed to complete.
    storage_part_id text NOT NULL,
    created_at   bigint  NOT NULL,
    PRIMARY KEY (upload_id, part_number)
);

-- Bytes a workspace keeps: finished objects and the declared size of
-- unfinished uploads (ADR-0262 §6). File-request bytes expire within minutes
-- and do not count.
CREATE TABLE IF NOT EXISTS workspace_object_usage (
    org_id         text   NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id   text   NOT NULL,
    byte_count     bigint NOT NULL DEFAULT 0,
    object_count   bigint NOT NULL DEFAULT 0,
    reserved_bytes bigint NOT NULL DEFAULT 0,
    updated_at     bigint NOT NULL,
    PRIMARY KEY (org_id, workspace_id),
    FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

-- Storage keys whose bytes are to be deleted, and backend uploads to abort.
-- No row-level security: triggers write it from any tenant context,
-- including cascades from an organization's deletion, and it holds keys
-- only, never content. `not_before` lets a writer protect a key it is still
-- writing: if the writer dies, the reaper collects the bytes after it.
CREATE TABLE IF NOT EXISTS object_reclaims (
    id                bigserial PRIMARY KEY,
    storage_key       text    NOT NULL,
    storage_upload_id text,
    not_before        bigint  NOT NULL,
    attempts          integer NOT NULL DEFAULT 0,
    last_error        text
);
CREATE UNIQUE INDEX IF NOT EXISTS object_reclaims_target
    ON object_reclaims (storage_key, (coalesce(storage_upload_id, '')));
CREATE INDEX IF NOT EXISTS object_reclaims_due ON object_reclaims (not_before);

CREATE OR REPLACE FUNCTION object_clock_ms() RETURNS bigint
LANGUAGE sql VOLATILE AS $$
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
$$;

CREATE OR REPLACE FUNCTION object_counts_toward_quota(purpose text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT purpose IN ('chat_attachment', 'team_file');
$$;

-- Increases upsert; decreases only update, because a decrease can come from
-- a cascade that is deleting the workspace (and its usage row) right now.
CREATE OR REPLACE FUNCTION object_usage_increase(p_org text, p_workspace text, p_bytes bigint, p_objects bigint, p_reserved bigint)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO workspace_object_usage (org_id, workspace_id, byte_count, object_count, reserved_bytes, updated_at)
    VALUES (p_org, p_workspace, p_bytes, p_objects, p_reserved, object_clock_ms())
    ON CONFLICT (org_id, workspace_id) DO UPDATE SET
        byte_count = workspace_object_usage.byte_count + EXCLUDED.byte_count,
        object_count = workspace_object_usage.object_count + EXCLUDED.object_count,
        reserved_bytes = workspace_object_usage.reserved_bytes + EXCLUDED.reserved_bytes,
        updated_at = EXCLUDED.updated_at;
$$;

CREATE OR REPLACE FUNCTION object_usage_decrease(p_org text, p_workspace text, p_bytes bigint, p_objects bigint, p_reserved bigint)
RETURNS void LANGUAGE sql AS $$
    UPDATE workspace_object_usage SET
        byte_count = GREATEST(byte_count - p_bytes, 0),
        object_count = GREATEST(object_count - p_objects, 0),
        reserved_bytes = GREATEST(reserved_bytes - p_reserved, 0),
        updated_at = object_clock_ms()
    WHERE org_id = p_org AND workspace_id = p_workspace;
$$;

CREATE OR REPLACE FUNCTION object_queue_reclaim(p_key text, p_upload text, p_not_before bigint)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO object_reclaims (storage_key, storage_upload_id, not_before)
    VALUES (p_key, p_upload, p_not_before)
    ON CONFLICT (storage_key, (coalesce(storage_upload_id, '')))
    DO UPDATE SET not_before = LEAST(object_reclaims.not_before, EXCLUDED.not_before);
$$;

CREATE OR REPLACE FUNCTION objects_track() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF object_counts_toward_quota(NEW.purpose) THEN
            PERFORM object_usage_increase(NEW.org_id, NEW.workspace_id, NEW.byte_length, 1, 0);
        END IF;
        RETURN NEW;
    END IF;
    IF object_counts_toward_quota(OLD.purpose) THEN
        PERFORM object_usage_decrease(OLD.org_id, OLD.workspace_id, OLD.byte_length, 1, 0);
    END IF;
    PERFORM object_queue_reclaim(OLD.storage_key, NULL, object_clock_ms());
    RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS objects_track ON objects;
CREATE TRIGGER objects_track AFTER INSERT OR DELETE ON objects
    FOR EACH ROW EXECUTE FUNCTION objects_track();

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
    -- An unfinished upload deleted by a cascade still holds a backend upload.
    IF TG_OP = 'DELETE' AND was_open THEN
        PERFORM object_queue_reclaim(OLD.storage_key, OLD.storage_upload_id, object_clock_ms());
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS object_uploads_track ON object_uploads;
CREATE TRIGGER object_uploads_track AFTER INSERT OR UPDATE OF status OR DELETE ON object_uploads
    FOR EACH ROW EXECUTE FUNCTION object_uploads_track();

-- Tenant isolation, plus one cross-tenant door for the reaper: a
-- transaction that sets app.object_maintenance = 'reap' may read and write
-- these tables (and only these) in every organization.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'objects', 'object_uploads', 'object_upload_parts', 'workspace_object_usage'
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
      'CREATE POLICY %I ON %I USING (nullif(current_setting(''app.object_maintenance'', true), '''') = ''reap'') WITH CHECK (nullif(current_setting(''app.object_maintenance'', true), '''') = ''reap'')',
      table_name || '_maintenance', table_name
    );
  END LOOP;
END $$;

-- Shared-chat attachments point at their object. The size cap moves to the
-- deployment's settings, and an attachment a published message names but
-- whose bytes cannot be verified becomes `unavailable` instead of blocking
-- every reader. A binary from before this migration still reads object_key.
ALTER TABLE chat_attachments
    ADD COLUMN IF NOT EXISTS object_id text REFERENCES objects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS chat_attachments_object ON chat_attachments (object_id) WHERE object_id IS NOT NULL;
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chat_attachments_byte_length_check'
          AND pg_get_constraintdef(oid) LIKE '%52428800%'
    ) THEN
        ALTER TABLE chat_attachments DROP CONSTRAINT chat_attachments_byte_length_check;
        ALTER TABLE chat_attachments ADD CONSTRAINT chat_attachments_byte_length_check CHECK (byte_length >= 0);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chat_attachments_status_check'
          AND pg_get_constraintdef(oid) LIKE '%unavailable%'
    ) THEN
        ALTER TABLE chat_attachments DROP CONSTRAINT IF EXISTS chat_attachments_status_check;
        ALTER TABLE chat_attachments ADD CONSTRAINT chat_attachments_status_check
            CHECK (status IN ('pending', 'available', 'unavailable', 'deleted'));
    END IF;
END $$;

-- A Host's read answer is stored before the request completes; the key
-- waits here until the answer names it.
ALTER TABLE host_file_requests ADD COLUMN IF NOT EXISTS result_staged_object_key text;

-- Deleting an attachment row (a conversation's deletion cascades to it)
-- releases its object; the object's own trigger queues the bytes.
CREATE OR REPLACE FUNCTION chat_attachments_release_object() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.object_id IS NOT NULL THEN
        DELETE FROM objects WHERE id = OLD.object_id;
    END IF;
    RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS chat_attachments_release_object ON chat_attachments;
CREATE TRIGGER chat_attachments_release_object AFTER DELETE ON chat_attachments
    FOR EACH ROW EXECUTE FUNCTION chat_attachments_release_object();

-- Register existing committed attachments under their current keys, without
-- copying bytes. Under a migrator that cannot see every tenant this finds
-- nothing; the server then registers each one the first time it is used.
INSERT INTO objects (id, org_id, workspace_id, purpose, storage_key, byte_length, sha256, media_type,
                     status, created_by_user_id, created_at, updated_at)
SELECT 'obj_' || md5(a.org_id || '/' || a.id), a.org_id, a.workspace_id, 'chat_attachment', a.object_key,
       a.byte_length, lower(a.sha256), a.media_type, 'referenced', a.created_by_user_id, a.created_at, a.updated_at
FROM chat_attachments a
WHERE a.status = 'available' AND a.object_id IS NULL AND lower(a.sha256) ~ '^[0-9a-f]{64}$'
ON CONFLICT DO NOTHING;
UPDATE chat_attachments a SET object_id = o.id
FROM objects o
WHERE a.object_id IS NULL AND a.status = 'available' AND o.storage_key = a.object_key AND o.org_id = a.org_id;
