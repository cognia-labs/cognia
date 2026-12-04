-- Permission audit fixes (docs/evidence/2026-11-19-workspace-permissions-gap-audit.md).

-- F20: an invitation is redeemed seat first (`local_applied`), identity
-- provider second. The state list gains the step between them.
ALTER TABLE identity_provisioning_operations
    DROP CONSTRAINT IF EXISTS identity_provisioning_operations_state_check;
ALTER TABLE identity_provisioning_operations
    ADD CONSTRAINT identity_provisioning_operations_state_check
    CHECK (state IN ('pending', 'local_applied', 'idp_applied', 'committed'));

-- A14, F05: audit reads filter by the resource an event names and by the
-- people it names before they are paged, so each filter has an index that
-- keeps the newest-first order.
CREATE INDEX IF NOT EXISTS authz_audit_org_resource_time
    ON authorization_audit_events (org_id, resource_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS authz_audit_org_actor_time
    ON authorization_audit_events (org_id, actor_user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS authz_audit_org_target_time
    ON authorization_audit_events (org_id, target_user_id, created_at DESC, id DESC)
    WHERE target_user_id IS NOT NULL;

-- F37: invitation pages are cut by (created_at, id) newest first.
CREATE INDEX IF NOT EXISTS organization_invitations_org_page
    ON organization_invitations (org_id, created_at DESC, id DESC);

-- A09: a conversation read under an emergency grant notifies its members.
ALTER TABLE collab_notifications
    DROP CONSTRAINT IF EXISTS collab_notifications_kind_check;
ALTER TABLE collab_notifications
    ADD CONSTRAINT collab_notifications_kind_check
    CHECK (kind IN ('issue.assigned', 'issue.mentioned',
                    'chat.approval_requested', 'chat.invited',
                    'chat.break_glass_read'));
