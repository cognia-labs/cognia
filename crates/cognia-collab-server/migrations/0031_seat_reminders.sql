-- One preference per person and organization. Acks expire with the seat.
ALTER TABLE collab_notifications DROP CONSTRAINT IF EXISTS collab_notifications_kind_check;
ALTER TABLE collab_notifications ADD CONSTRAINT collab_notifications_kind_check
  CHECK (kind IN ('issue.assigned', 'issue.mentioned', 'chat.approval_requested',
                  'chat.invited', 'chat.break_glass_read', 'workspace.seat_expiring'));

CREATE TABLE IF NOT EXISTS seat_reminder_preferences (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  days int NOT NULL CHECK (days IN (1,7,14,30)),
  PRIMARY KEY (org_id,user_id)
);
CREATE TABLE IF NOT EXISTS seat_reminder_acks (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (org_id,user_id,dedupe_key)
);
CREATE INDEX IF NOT EXISTS seat_reminder_acks_expiry ON seat_reminder_acks(org_id,expires_at);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['seat_reminder_preferences','seat_reminder_acks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS reminder_tenant ON %I',t);
    EXECUTE format('CREATE POLICY reminder_tenant ON %I USING (org_id = current_setting(''app.tenant_id'',true)) WITH CHECK (org_id = current_setting(''app.tenant_id'',true))',t);
  END LOOP;
END $$;
