-- When the controller stored a collected log line, by the database's clock.
--
-- Retention counts from here and not from `timestamp`, which the target wrote:
-- a target whose clock runs ahead would keep its lines for ever, and the first
-- collection from a quiet server may bring lines that are already old.
--
-- Lines from before this column are dated to the start that adds it. Nothing
-- recorded when they came, and this keeps them for a full period more.
ALTER TABLE log_entries
    ADD COLUMN IF NOT EXISTS collected_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS log_entries_collected_idx
    ON log_entries (collected_at);
