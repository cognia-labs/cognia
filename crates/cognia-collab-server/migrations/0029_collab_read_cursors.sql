-- Retain the last published read cursor even after notification retention
-- removes the row it originally belonged to. Existing recipients initialize
-- it from the current read index on their first subsequent write.
ALTER TABLE collab_notification_cursors ADD COLUMN IF NOT EXISTS last_read_at bigint;

-- History reads project redactions for only the messages in the page.
CREATE INDEX IF NOT EXISTS chat_events_redacted_target
    ON chat_session_events (org_id, session_id, (payload->>'targetMessageId'))
    WHERE kind = 'message.redacted';
