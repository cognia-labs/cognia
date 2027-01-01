-- What the controller keeps so that its records match what happened on the
-- target (ADR-0059).
--
-- `store.rs` runs every migration on every start, in one transaction: each
-- statement here has to be repeatable, and no other connection ever sees the
-- `append_operation_event` of 0001 in place of the one below.

-- The agent an operation was given to and exactly what it was given. An
-- operation whose result is not known is sent again to that agent only, under
-- the same id, and never to another one.
ALTER TABLE operations ADD COLUMN IF NOT EXISTS dispatched_agent TEXT;
ALTER TABLE operations ADD COLUMN IF NOT EXISTS dispatched_payload JSONB;

-- A target's lock lasts until its operation ends, so it has no lease of its own.
ALTER TABLE target_operation_locks ALTER COLUMN lease_owner DROP NOT NULL;
ALTER TABLE target_operation_locks ALTER COLUMN lease_expires_at DROP NOT NULL;

-- `release_digest` is the last release an agent verified. Set when a release
-- operation ended without one, so the target may be running something else.
ALTER TABLE server_reports
    ADD COLUMN IF NOT EXISTS release_unknown BOOLEAN NOT NULL DEFAULT FALSE;

-- The answer an idempotent registration was given. NULL on registrations from
-- before this migration.
ALTER TABLE target_registrations ADD COLUMN IF NOT EXISTS response JSONB;

-- Where the last log collection of a target stopped, in the target's own log.
CREATE TABLE IF NOT EXISTS log_cursors (
    tenant_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    -- As the platform wrote it: TIMESTAMPTZ would round its nanoseconds.
    source_timestamp TEXT NOT NULL,
    -- Collected lines that carry that timestamp.
    lines BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, target_id)
);

ALTER TABLE log_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE log_cursors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_log_cursors ON log_cursors;
CREATE POLICY tenant_log_cursors ON log_cursors
    USING (ops_tenant_visible(tenant_id))
    WITH CHECK (ops_tenant_visible(tenant_id));

-- Event ids are the cursor of `/v1/events`, so a tenant's ids have to appear in
-- their own order. A sequence alone hands them out at INSERT: a transaction
-- that commits late would put an id behind a cursor that has already passed it.
-- The lock makes a tenant's event writers commit one after the other.
CREATE OR REPLACE FUNCTION append_operation_event() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('operation_events:' || NEW.tenant_id, 0));
        INSERT INTO operation_events (tenant_id, operation_id, target_id, state, message)
        VALUES (NEW.tenant_id, NEW.id, NEW.target_id, NEW.state, 'operation ' || NEW.state);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
