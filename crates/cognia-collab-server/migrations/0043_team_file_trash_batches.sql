-- ADR-0262 §2: a folder deleted for good takes what went to the Trash with it
-- and nothing else from its path.
--
-- Something that was trashed on its own before may still be inside. Where it
-- was decides who may see it, so the folder's row stays until nothing is
-- inside any more, and `purged_at` says it is gone for everybody. The access
-- given and asked for on it ends at once, as with a deleted row (0042).
--
-- The indexes answer "is anything inside", for the sweep and for the foreign
-- keys themselves; the older ones cover live rows only.
--
-- Every statement is idempotent: migrations re-run on every boot.
ALTER TABLE team_file_folders ADD COLUMN IF NOT EXISTS purged_at bigint;

CREATE INDEX IF NOT EXISTS team_file_entries_folder
    ON team_file_entries (folder_id) WHERE folder_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_file_folders_parent
    ON team_file_folders (parent_folder_id) WHERE parent_folder_id IS NOT NULL;

DROP TRIGGER IF EXISTS team_file_folders_forget_purged ON team_file_folders;
CREATE TRIGGER team_file_folders_forget_purged AFTER UPDATE OF purged_at ON team_file_folders
    FOR EACH ROW WHEN (OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL)
    EXECUTE FUNCTION team_file_resource_forget('folder');
