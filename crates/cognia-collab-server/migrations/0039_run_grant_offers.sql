-- Whoever offers access to a run cannot know the recipient's device. The
-- recipient names it when they confirm; until then no device matches.
ALTER TABLE resource_grants ALTER COLUMN device_id DROP NOT NULL;

-- The one statement of every kind since 0037: 0031 is skipped at boot once
-- 0037's table exists.
ALTER TABLE collab_notifications DROP CONSTRAINT IF EXISTS collab_notifications_kind_check;
ALTER TABLE collab_notifications ADD CONSTRAINT collab_notifications_kind_check
  CHECK (kind IN ('issue.assigned', 'issue.mentioned', 'chat.approval_requested',
                  'chat.invited', 'chat.break_glass_read', 'workspace.seat_expiring',
                  'workspace.access_requested', 'workspace.access_decided',
                  'workspace.access_review_due', 'run.grant_offered'));
