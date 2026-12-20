-- ADR-0272 W2/W3/W4/W7: Multi-user Host & cloud desktop isolation ledger.
-- Adds single-writer member partitions with membership_epoch + data_generation
-- and Q2 30-day offboarding quarantine, versioned explicit resource grants,
-- one-use execution permits serialized with standing revocation, cross-Host
-- 4-dimension capacity reservations, team service principals, 8-state
-- member cloud desktop allocations, and typed session isolation scopes — all
-- protected by composite org/generation foreign keys and FORCE ROW LEVEL SECURITY
-- bound to `app.tenant_id`.

-- Typed session isolation classification (ADR-0272 §3.2): distinguishes shared
-- workspace sessions from private member partitions and assistance projections
-- so break-glass authorization never relies on title/id string prefixes.
ALTER TABLE chat_sessions
    ADD COLUMN IF NOT EXISTS isolation_scope TEXT NOT NULL DEFAULT 'workspace_shared'
    CHECK (isolation_scope IN ('workspace_shared', 'member_private', 'assistance_projection'));

CREATE TABLE IF NOT EXISTS member_partitions (
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    subject_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    partition_id TEXT NOT NULL,
    membership_epoch BIGINT NOT NULL CHECK (membership_epoch >= 1),
    data_generation BIGINT NOT NULL CHECK (data_generation >= 1),
    home_host_id TEXT NOT NULL,
    placement_epoch BIGINT NOT NULL DEFAULT 1 CHECK (placement_epoch >= 1),
    state TEXT NOT NULL CHECK (state IN ('active', 'quarantined', 'purging', 'purged')),
    quarantined_at TIMESTAMPTZ,
    retention_expires_at TIMESTAMPTZ,
    deletion_confirmed_at TIMESTAMPTZ,
    revision BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (org_id, subject_id, membership_epoch, data_generation),
    UNIQUE (org_id, subject_id, data_generation),
    UNIQUE (org_id, partition_id, data_generation)
);

-- Single active writable home Host per (org_id, subject_id) (ADR-0272 §3.1).
CREATE UNIQUE INDEX IF NOT EXISTS member_partitions_single_active_idx
    ON member_partitions (org_id, subject_id)
    WHERE state = 'active';

CREATE TABLE IF NOT EXISTS resource_grants (
    grant_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    issuer_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    device_id TEXT NOT NULL,
    resource_kind TEXT NOT NULL CHECK (resource_kind IN ('run', 'workspace_snapshot', 'desktop', 'assistance_guest')),
    resource_id TEXT NOT NULL,
    resource_generation BIGINT NOT NULL CHECK (resource_generation >= 1),
    actions JSONB NOT NULL,
    purpose TEXT NOT NULL,
    not_after TIMESTAMPTZ NOT NULL,
    recipient_confirmed_at TIMESTAMPTZ,
    revision BIGINT NOT NULL DEFAULT 1,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (org_id, owner_id, resource_generation)
        REFERENCES member_partitions (org_id, subject_id, data_generation) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS resource_grants_lookup_idx
    ON resource_grants (org_id, resource_kind, resource_id, resource_generation)
    WHERE revoked_at IS NULL;

-- One-use execution permits serialized against standing revocation (ADR-0272 §3.4).
CREATE TABLE IF NOT EXISTS execution_permits (
    permit_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    subject_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    data_generation BIGINT NOT NULL DEFAULT 1 CHECK (data_generation >= 1),
    host_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    auth_revision BIGINT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (org_id, actor_id, operation_id),
    FOREIGN KEY (org_id, subject_id, data_generation)
        REFERENCES member_partitions (org_id, subject_id, data_generation) ON DELETE RESTRICT
);

-- Cross-Host 4-dimension capacity & billing reservations (ADR-0272 §5.1–§5.2).
CREATE TABLE IF NOT EXISTS org_capacity_reservations (
    reservation_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    host_id TEXT NOT NULL,
    pool_id TEXT NOT NULL,
    provider_account_ref TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    resource_generation BIGINT NOT NULL DEFAULT 1 CHECK (resource_generation >= 1),
    traffic_class TEXT NOT NULL CHECK (traffic_class IN ('interactive', 'derived', 'cleanup')),
    cpu_millis BIGINT NOT NULL DEFAULT 0 CHECK (cpu_millis >= 0),
    memory_mib BIGINT NOT NULL DEFAULT 0 CHECK (memory_mib >= 0),
    pids BIGINT NOT NULL DEFAULT 0 CHECK (pids >= 0),
    storage_mib BIGINT NOT NULL DEFAULT 0 CHECK (storage_mib >= 0),
    inodes BIGINT NOT NULL DEFAULT 0 CHECK (inodes >= 0),
    cost_cents_reserved BIGINT NOT NULL DEFAULT 0 CHECK (cost_cents_reserved >= 0),
    cost_cents_settled BIGINT,
    currency TEXT NOT NULL DEFAULT 'USD',
    billing_period TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'reserved', 'active', 'stop_pending', 'destroying', 'pending_reconcile', 'released', 'cancelled')),
    deadline_at TIMESTAMPTZ NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (org_id, owner_id, operation_id),
    FOREIGN KEY (org_id, owner_id, resource_generation)
        REFERENCES member_partitions (org_id, subject_id, data_generation) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS org_capacity_reservations_pool_active_idx
    ON org_capacity_reservations (org_id, pool_id, state)
    WHERE state IN ('reserved', 'active', 'stop_pending', 'destroying', 'pending_reconcile');

-- Team service principals strictly separated from internal service JWT and Host credentials (ADR-0272 §3.2–§3.3).
CREATE TABLE IF NOT EXISTS team_service_principals (
    service_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    entry_kind TEXT NOT NULL CHECK (entry_kind IN ('im_bot', 'scheduled_task', 'webhook')),
    responsible_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    budget_cents_monthly BIGINT NOT NULL CHECK (budget_cents_monthly > 0),
    spent_cents_month BIGINT NOT NULL DEFAULT 0 CHECK (spent_cents_month >= 0),
    tool_ceilings JSONB NOT NULL DEFAULT '{}'::jsonb,
    state TEXT NOT NULL CHECK (state IN ('active', 'paused_owner_departed', 'paused_budget', 'revoked')),
    revision BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (org_id, workspace_id)
        REFERENCES workspaces (org_id, id) ON DELETE CASCADE
);

-- Dedicated per-member cloud desktop allocations (ADR-0272 §7.2).
CREATE TABLE IF NOT EXISTS member_desktop_allocations (
    allocation_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    host_id TEXT NOT NULL,
    provider_account_ref TEXT NOT NULL,
    provider_instance_id TEXT,
    template_digest TEXT NOT NULL,
    data_generation BIGINT NOT NULL DEFAULT 1 CHECK (data_generation >= 1),
    desktop_kind TEXT NOT NULL DEFAULT 'private' CHECK (desktop_kind IN ('private', 'assistance_guest')),
    state TEXT NOT NULL CHECK (state IN ('quoted', 'reserved', 'provisioning', 'verified', 'active', 'paused', 'destroying', 'pending_reconcile', 'settled', 'quarantined')),
    quote_max_cents BIGINT NOT NULL CHECK (quote_max_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'USD',
    control_epoch BIGINT NOT NULL DEFAULT 1 CHECK (control_epoch >= 1),
    active_controller_device_id TEXT,
    hard_deadline_at TIMESTAMPTZ NOT NULL,
    provider_destroy_receipt TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    FOREIGN KEY (org_id, owner_id, data_generation)
        REFERENCES member_partitions (org_id, subject_id, data_generation) ON DELETE RESTRICT
);

-- Single live binding per provider instance ID across all allocations.
CREATE UNIQUE INDEX IF NOT EXISTS member_desktop_provider_instance_unique_idx
    ON member_desktop_allocations (provider_account_ref, provider_instance_id)
    WHERE provider_instance_id IS NOT NULL AND state <> 'settled';

-- Enforce tenant row-level security on all 6 tables using `app.tenant_id`
-- (matching `cognia_tenant_auth::rls` and migrations 0001–0032).
ALTER TABLE member_partitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_partitions FORCE ROW LEVEL SECURITY;
ALTER TABLE resource_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE resource_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE execution_permits ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_permits FORCE ROW LEVEL SECURITY;
ALTER TABLE org_capacity_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_capacity_reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE team_service_principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_service_principals FORCE ROW LEVEL SECURITY;
ALTER TABLE member_desktop_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_desktop_allocations FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'member_partitions',
        'resource_grants',
        'execution_permits',
        'org_capacity_reservations',
        'team_service_principals',
        'member_desktop_allocations'
    ]
    LOOP
        EXECUTE format(
            'DROP POLICY IF EXISTS tenant_isolation ON %I; CREATE POLICY tenant_isolation ON %I USING (org_id = nullif(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = nullif(current_setting(''app.tenant_id'', true), ''''));',
            tbl, tbl
        );
    END LOOP;
END $$;
