-- ADR-0276: the Host's ledger of member desktops. An offer is confirmed by its
-- owner and spent once; the allocation then moves only from the state the Host
-- says it is in. Every boot replays this file.
CREATE TABLE IF NOT EXISTS member_desktop_offers (
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    quote_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    host_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    provider_config_id TEXT NOT NULL,
    quote JSONB NOT NULL,
    data_generation BIGINT NOT NULL CHECK (data_generation >= 1),
    expires_at TIMESTAMPTZ NOT NULL,
    authorization_id TEXT,
    spent_on TEXT,
    PRIMARY KEY (org_id, quote_id),
    CHECK (spent_on IS NULL OR authorization_id IS NOT NULL)
);

ALTER TABLE member_desktop_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_desktop_offers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON member_desktop_offers;
CREATE POLICY tenant_isolation ON member_desktop_offers
    USING (org_id = nullif(current_setting('app.tenant_id', true), ''))
    WITH CHECK (org_id = nullif(current_setting('app.tenant_id', true), ''));

-- What the Host reads back after a restart. The columns beside it are what this
-- database holds it to.
ALTER TABLE member_desktop_allocations
    ADD COLUMN IF NOT EXISTS record JSONB;

-- One desktop per member until its removal is proven.
CREATE UNIQUE INDEX IF NOT EXISTS member_desktop_one_per_member_idx
    ON member_desktop_allocations (org_id, owner_id)
    WHERE desktop_kind = 'private' AND state <> 'settled';
