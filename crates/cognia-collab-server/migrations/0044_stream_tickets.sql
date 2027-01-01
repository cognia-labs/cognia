-- Single-use tickets that open a live stream or move one attachment's bytes.
--
-- They are kept here rather than in the server that minted them, so the next
-- request may reach any server on this database. Rows live for seconds and
-- their loss costs a client one more request, hence UNLOGGED. Only a digest
-- of the ticket is stored: reading this table opens nothing.
--
-- Every statement is idempotent: migrations re-run on every boot.
CREATE UNLOGGED TABLE IF NOT EXISTS stream_tickets (
    value_hash   text   PRIMARY KEY,
    org_id       text   NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    kind         text   NOT NULL,
    user_id      text   NOT NULL,
    workspace_id text,
    session_id   text,
    body         jsonb  NOT NULL,
    expires_at   bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS stream_tickets_live ON stream_tickets (org_id, kind, expires_at);
CREATE INDEX IF NOT EXISTS stream_tickets_expiry ON stream_tickets (expires_at);

ALTER TABLE stream_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE stream_tickets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stream_tickets_tenant ON stream_tickets;
CREATE POLICY stream_tickets_tenant ON stream_tickets
    USING (org_id = nullif(current_setting('app.tenant_id', true), ''))
    WITH CHECK (org_id = nullif(current_setting('app.tenant_id', true), ''));
-- The sweeper drops what nobody redeemed, for every organization.
DROP POLICY IF EXISTS stream_tickets_sweep ON stream_tickets;
CREATE POLICY stream_tickets_sweep ON stream_tickets
    USING (nullif(current_setting('app.stream_ticket_sweep', true), '') = 'expired')
    WITH CHECK (false);
