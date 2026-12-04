-- F06 (docs/evidence/2026-11-19-workspace-permissions-gap-audit.md): an
-- invitation may name its recipient, and a workspace seat may end.

-- The recipient's email, lower-cased. Redemption requires the redeemer's
-- verified email at the identity provider to be this one.
ALTER TABLE organization_invitations ADD COLUMN IF NOT EXISTS recipient_email text;
-- When the seat a workspace invitation gives ends. Always after the link's
-- own expiry, so the seat outlives the link that hands it out.
ALTER TABLE organization_invitations ADD COLUMN IF NOT EXISTS seat_expires_at bigint;
ALTER TABLE organization_invitations
    DROP CONSTRAINT IF EXISTS organization_invitations_recipient_email_check;
ALTER TABLE organization_invitations
    ADD CONSTRAINT organization_invitations_recipient_email_check
    CHECK (recipient_email IS NULL
        OR (recipient_email = lower(recipient_email) AND length(recipient_email) BETWEEN 3 AND 254));
ALTER TABLE organization_invitations
    DROP CONSTRAINT IF EXISTS organization_invitations_seat_expiry_check;
ALTER TABLE organization_invitations
    ADD CONSTRAINT organization_invitations_seat_expiry_check
    CHECK (seat_expires_at IS NULL OR (workspace_id IS NOT NULL AND seat_expires_at > expires_at));

-- A seat with an end. NULL is a seat that lasts until it is removed.
ALTER TABLE workspace_memberships ADD COLUMN IF NOT EXISTS expires_at bigint;
CREATE INDEX IF NOT EXISTS workspace_memberships_expiring
    ON workspace_memberships (expires_at) WHERE expires_at IS NOT NULL;

-- The seat-expiry sweeper finds lapsed seats across organizations under this
-- setting, read only: it sees the key and the end of a seat that has one, and
-- removes each in an ordinary tenant-scoped transaction.
DROP POLICY IF EXISTS workspace_memberships_expiry_finder ON workspace_memberships;
CREATE POLICY workspace_memberships_expiry_finder ON workspace_memberships
    FOR SELECT
    USING (nullif(current_setting('app.seat_expiry_sweep', true), '') = 'find' AND expires_at IS NOT NULL);
