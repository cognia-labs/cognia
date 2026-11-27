-- Team file pins become leases (ADR-0262 S6). A run input pins the version it
-- names for as long as the run lives; the Host that runs it renews the pin
-- while the run goes on and removes it when the run ends. A pin whose Host
-- crashed or went away lapses at `expires_at`, and the sweeper removes it, so
-- it can no longer hold back retention or a purge for good.
--
-- Every migration runs again on each boot, so each statement is idempotent.
-- Pins made before this migration get a day from when they were made.

ALTER TABLE team_file_pins ADD COLUMN IF NOT EXISTS expires_at bigint;
UPDATE team_file_pins SET expires_at = created_at + 86400000 WHERE expires_at IS NULL;
ALTER TABLE team_file_pins ALTER COLUMN expires_at SET NOT NULL;

-- The sweeper's lookup of lapsed pins across every organization.
CREATE INDEX IF NOT EXISTS team_file_pins_expires_at ON team_file_pins (expires_at);
