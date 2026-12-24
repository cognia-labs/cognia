//! What a member holds beyond their role and seats: runs, the private storage
//! behind them, access they gave or got, and team services they answer for.
//!
//! Withdrawing standing ends or parks each of these in its own transaction
//! ([`super::pg_withdraw_org_standing`]) and restoring standing brings none of
//! them back. Nothing here reads what is inside any of them.
use super::*;
use super::execution::{limits_of, Charge, Limits};
use serde::{Deserialize, Serialize};

use crate::paging::{self, PAGE_ROWS};

/// The most of one member's services and sealed storage shown before a change
/// to their standing. The counts beside them are of everything.
const MEMBER_ROWS: i64 = 20;

/// Private storage kept after its member lost their standing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedStorage {
    pub user_id: String,
    pub display_name: String,
    pub sealed_at: i64,
    pub kept_until: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamService {
    pub service_id: String,
    pub entry_kind: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub responsible_user_id: String,
    pub responsible_name: String,
    pub budget_cents_monthly: i64,
    pub state: String,
    pub revision: i64,
}

/// One member's, for whoever is about to pause, resume or remove them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberResources {
    /// Private storage is in use and would be sealed.
    pub storage_active: bool,
    pub sealed_storage: Vec<SealedStorage>,
    pub active_runs: i64,
    /// Live access to a run they gave or got.
    pub run_grants: i64,
    /// Active ones first, then those paused since they lost their standing.
    pub services: Vec<TeamService>,
    pub active_services_total: i64,
    pub paused_services_total: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Departures {
    pub sealed_storage: Vec<SealedStorage>,
    pub paused_services: Vec<TeamService>,
    /// Everything left behind, on this page or not.
    pub sealed_storage_total: i64,
    pub paused_services_total: i64,
    #[serde(skip)]
    pub next: Option<DeparturesKey>,
}

/// Both lists go on together, each after its own last row. `None` for one that
/// has ended.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeparturesKey {
    /// End of retention in microseconds, and whose storage it is.
    storage: Option<(i64, String)>,
    service: Option<String>,
}

/// Somebody who may take a team service over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceCandidate {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Held {
    #[serde(flatten)]
    pub charge: Charge,
    pub runs: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberHeld {
    pub user_id: String,
    pub display_name: String,
    pub held: Held,
}

/// What the organization's runs reserve right now, across every Host. It is
/// what was asked for, not what the processes use.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionCapacity {
    /// `None` when the operator set none: nothing is admitted then.
    pub limits: Option<Limits>,
    pub held: Held,
    /// Whoever holds anything, the most runs first.
    pub members: Vec<MemberHeld>,
    #[serde(skip)]
    pub next: Option<CapacityKey>,
}

/// How many runs the last member shown holds, and who they are.
pub type CapacityKey = (i64, String);

/// A store without the ledger holds none of these.
#[async_trait]
pub trait ResourceStore: Send + Sync {
    async fn member_resources(&self, _org_id: &str, _user_id: &str) -> Result<MemberResources, StoreError> {
        Ok(MemberResources::default())
    }

    /// Storage still within its retention, the soonest to end first, and
    /// services waiting for somebody new.
    async fn departures(&self, _org_id: &str, _after: Option<DeparturesKey>) -> Result<Departures, StoreError> {
        Ok(Departures::default())
    }

    /// Who may take `service_id` over, by id: exactly whom
    /// [`Self::hand_over_service`] accepts, organization managers without a
    /// seat included. `after` continues behind that person.
    async fn service_candidates(
        &self, _org_id: &str, _service_id: &str, _after: Option<String>, _now: i64,
    ) -> Result<(Vec<ServiceCandidate>, Option<String>), StoreError> {
        Err(StoreError::NotFound)
    }

    /// Make `to` answer for a service paused since its person left, and start
    /// it again. `to` has to be able to run work in its workspace. Refused
    /// `service_changed` unless it is still paused at `revision`. Commits with
    /// its audit row; nothing private to the previous person moves.
    async fn hand_over_service(
        &self, _org_id: &str, _service_id: &str, _revision: i64, _to: &str, _context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        Err(StoreError::NotFound)
    }

    async fn execution_capacity(&self, org_id: &str, _after: Option<CapacityKey>) -> Result<ExecutionCapacity, StoreError> {
        Ok(ExecutionCapacity { limits: limits_of(org_id), ..Default::default() })
    }
}

impl ResourceStore for InMemoryStore {}

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

/// Ordered in microseconds, the column's own precision, so two rows of one
/// millisecond keep their places from page to page.
const SEALED: &str = "SELECT subject_id,name,sealed_at,kept_until,ends FROM (
      SELECT p.subject_id,coalesce(u.display_name,'') AS name,floor(extract(epoch from p.quarantined_at)*1000)::bigint AS sealed_at,
        floor(extract(epoch from p.retention_expires_at)*1000)::bigint AS kept_until,
        (extract(epoch from p.retention_expires_at)*1000000)::bigint AS ends
      FROM member_partitions p LEFT JOIN users u ON u.id=p.subject_id
      WHERE p.org_id=$1 AND ($2::text IS NULL OR p.subject_id=$2) AND p.state='quarantined' AND p.retention_expires_at>now()) kept
    WHERE $3::bigint IS NULL OR (ends,subject_id)>($3,$4::text) ORDER BY ends,subject_id LIMIT $5";

fn sealed(row: &tokio_postgres::Row) -> SealedStorage {
    SealedStorage { user_id: row.get(0), display_name: row.get(1), sealed_at: row.get(2), kept_until: row.get(3) }
}

const SERVICES: &str = "SELECT s.service_id,s.entry_kind,s.workspace_id,coalesce(w.name,''),s.responsible_user_id,
    coalesce(u.display_name,''),s.budget_cents_monthly,s.state,s.revision
    FROM team_service_principals s LEFT JOIN workspaces w ON w.org_id=s.org_id AND w.id=s.workspace_id
    LEFT JOIN users u ON u.id=s.responsible_user_id
    WHERE s.org_id=$1 AND ($2::text IS NULL OR s.responsible_user_id=$2) AND s.state=ANY($3) AND ($4::text IS NULL OR s.service_id>$4)
    ORDER BY s.state<>'active',s.service_id LIMIT $5";

/// The rule for who answers for a team service: a member of the organization
/// who may run work in its workspace.
fn may_answer(role: Option<OrgRole>, seat: Option<WorkspaceRole>) -> bool {
    role.is_some() && cognia_tenant_auth::actions::actions_for(role, seat)
        .contains(&cognia_tenant_auth::actions::Action::ExecutionRequest)
}

fn service(row: &tokio_postgres::Row) -> TeamService {
    TeamService {
        service_id: row.get(0), entry_kind: row.get(1), workspace_id: row.get(2), workspace_name: row.get(3),
        responsible_user_id: row.get(4), responsible_name: row.get(5), budget_cents_monthly: row.get(6),
        state: row.get(7), revision: row.get(8),
    }
}

fn held(row: &tokio_postgres::Row, at: usize) -> Held {
    Held {
        charge: Charge {
            cpu_millis: row.get(at), memory_mib: row.get(at + 1), pids: row.get(at + 2),
            storage_mib: row.get(at + 3), inodes: row.get(at + 4),
        },
        runs: row.get(at + 5),
    }
}

#[async_trait]
impl ResourceStore for PgStore {
    async fn member_resources(&self, org_id: &str, user_id: &str) -> Result<MemberResources, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let user = Some(user_id);
        let counts = tx.query_one("SELECT
            EXISTS(SELECT 1 FROM member_partitions WHERE org_id=$1 AND subject_id=$2 AND state='active'),
            (SELECT count(*) FROM org_capacity_reservations WHERE org_id=$1 AND owner_id=$2 AND state NOT IN ('released','cancelled')),
            (SELECT count(*) FROM resource_grants WHERE org_id=$1 AND $2 IN (owner_id,recipient_id) AND revoked_at IS NULL AND not_after>now()),
            (SELECT count(*) FROM team_service_principals WHERE org_id=$1 AND responsible_user_id=$2 AND state='active'),
            (SELECT count(*) FROM team_service_principals WHERE org_id=$1 AND responsible_user_id=$2 AND state='paused_owner_departed')",
            &[&org_id, &user_id]).await.map_err(db)?;
        let sealed_storage = tx.query(SEALED, &[&org_id, &user, &None::<i64>, &None::<&str>, &MEMBER_ROWS])
            .await.map_err(db)?.iter().map(sealed).collect();
        let services = tx.query(SERVICES, &[&org_id, &user, &["active", "paused_owner_departed"].as_slice(), &None::<&str>, &MEMBER_ROWS])
            .await.map_err(db)?.iter().map(service).collect();
        Ok(MemberResources {
            storage_active: counts.get(0), active_runs: counts.get(1), run_grants: counts.get(2),
            active_services_total: counts.get(3), paused_services_total: counts.get(4), sealed_storage, services,
        })
    }

    async fn departures(&self, org_id: &str, after: Option<DeparturesKey>) -> Result<Departures, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let totals = tx.query_one("SELECT
            (SELECT count(*) FROM member_partitions WHERE org_id=$1 AND state='quarantined' AND retention_expires_at>now()),
            (SELECT count(*) FROM team_service_principals WHERE org_id=$1 AND state='paused_owner_departed')",
            &[&org_id]).await.map_err(db)?;
        let mut left = Departures { sealed_storage_total: totals.get(0), paused_services_total: totals.get(1), ..Default::default() };
        let (first, after) = (after.is_none(), after.unwrap_or_default());
        let (most, mut next) = (PAGE_ROWS as i64 + 1, DeparturesKey::default());
        if first || after.storage.is_some() {
            let (ends, subject) = after.storage.unzip();
            let mut rows = tx.query(SEALED, &[&org_id, &None::<&str>, &ends, &subject, &most]).await.map_err(db)?;
            next.storage = paging::cut(&mut rows, |row| (row.get(4), row.get(0)));
            left.sealed_storage = rows.iter().map(sealed).collect();
        }
        if first || after.service.is_some() {
            let mut rows = tx.query(SERVICES, &[&org_id, &None::<&str>, &["paused_owner_departed"].as_slice(), &after.service, &most])
                .await.map_err(db)?;
            next.service = paging::cut(&mut rows, |row| row.get(0));
            left.paused_services = rows.iter().map(service).collect();
        }
        left.next = (next != DeparturesKey::default()).then_some(next);
        Ok(left)
    }

    async fn service_candidates(
        &self, org_id: &str, service_id: &str, after: Option<String>, now: i64,
    ) -> Result<(Vec<ServiceCandidate>, Option<String>), StoreError> {
        // The two halves of `may_answer`: a role that may anywhere, and a seat
        // that lets a plain member.
        let roles: Vec<&str> = [OrgRole::Owner, OrgRole::Admin, OrgRole::Member].into_iter()
            .filter(|role| may_answer(Some(*role), None)).map(OrgRole::as_str).collect();
        let seats: Vec<&str> = [WorkspaceRole::Maintainer, WorkspaceRole::Member, WorkspaceRole::Viewer].into_iter()
            .filter(|seat| may_answer(Some(OrgRole::Member), Some(*seat))).map(WorkspaceRole::as_str).collect();
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let workspace: String = tx.query_opt("SELECT workspace_id FROM team_service_principals WHERE org_id=$1 AND service_id=$2",
            &[&org_id, &service_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?.get(0);
        let mut people = tx.query("SELECT o.user_id,u.display_name FROM org_memberships o JOIN users u ON u.id=o.user_id
            WHERE o.org_id=$1 AND o.paused_at IS NULL AND ($3::text IS NULL OR o.user_id>$3) AND (o.role=ANY($4) OR EXISTS (
              SELECT 1 FROM workspace_memberships m WHERE m.org_id=o.org_id AND m.workspace_id=$2 AND m.user_id=o.user_id
              AND m.role=ANY($5) AND (m.expires_at IS NULL OR m.expires_at>$6)))
            ORDER BY o.user_id LIMIT $7",
            &[&org_id, &workspace, &after, &roles, &seats, &now, &(PAGE_ROWS as i64 + 1)]).await.map_err(db)?
            .iter().map(|row| ServiceCandidate { user_id: row.get(0), display_name: row.get(1) }).collect();
        let next = paging::cut(&mut people, |person| person.user_id.clone());
        Ok((people, next))
    }

    async fn hand_over_service(
        &self, org_id: &str, service_id: &str, revision: i64, to: &str, context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        const CHANGED: StoreError = StoreError::Refused("service_changed");
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        // The order withdrawing standing takes them in, so neither the caller
        // nor `to` can lose theirs in between.
        let people = pg_lock_org_memberships(&tx, org_id, &[&context.actor_user_id, to]).await?;
        if !matches!(locked_org_role(&people, &context.actor_user_id)?, Some(OrgRole::Owner | OrgRole::Admin)) {
            return Err(StoreError::Forbidden);
        }
        let row = tx.query_opt("SELECT s.workspace_id,s.responsible_user_id,s.state,s.revision,w.state
            FROM team_service_principals s JOIN workspaces w ON w.org_id=s.org_id AND w.id=s.workspace_id
            WHERE s.org_id=$1 AND s.service_id=$2 FOR UPDATE OF s",
            &[&org_id, &service_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
        if row.get::<_, String>(2) != "paused_owner_departed" || row.get::<_, i64>(3) != revision {
            return Err(CHANGED);
        }
        if let Some(refusal) = WorkspaceState::parse(&row.get::<_, String>(4))?.write_refusal() {
            return Err(refusal);
        }
        let workspace: String = row.get(0);
        let seat = tx.query_opt("SELECT role FROM unpaused_workspace_memberships
            WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3 AND (expires_at IS NULL OR expires_at>$4)",
            &[&org_id, &workspace, &to, &context.now]).await.map_err(db)?
            .map(|row| WorkspaceRole::parse(&row.get::<_, String>(0)).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()?;
        if !may_answer(locked_org_role(&people, to)?, seat) {
            return Err(StoreError::Refused("recipient_ineligible"));
        }
        tx.execute("UPDATE team_service_principals SET responsible_user_id=$3,state='active',revision=revision+1,updated_at=now()
            WHERE org_id=$1 AND service_id=$2", &[&org_id, &service_id, &to]).await.map_err(db)?;
        let mut context = context;
        if !context.source.is_object() {
            context.source = serde_json::json!({});
        }
        context.source["resourceType"] = serde_json::json!("team_service");
        context.source["resourceId"] = serde_json::json!(service_id);
        context.source["previousUserId"] = serde_json::json!(row.get::<_, String>(1));
        let event = membership_audit_event(org_id, Some(workspace), to, "workspace.service.handed_over", None, None, context);
        insert_authorization_audit(&tx, &event).await?;
        tx.commit().await.map_err(db)
    }

    async fn execution_capacity(&self, org_id: &str, after: Option<CapacityKey>) -> Result<ExecutionCapacity, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let (runs, owner) = after.unzip();
        // One statement, so a first page that is the only one adds up to the total.
        let rows = tx.query("SELECT r.owner_id,coalesce(max(u.display_name),''),
            sum(cpu_millis)::bigint,sum(memory_mib)::bigint,sum(pids)::bigint,sum(storage_mib)::bigint,sum(inodes)::bigint,count(*)
            FROM org_capacity_reservations r LEFT JOIN users u ON u.id=r.owner_id
            WHERE r.org_id=$1 AND r.state NOT IN ('released','cancelled')
            GROUP BY GROUPING SETS ((r.owner_id),())
            HAVING r.owner_id IS NULL OR $3::bigint IS NULL OR count(*)<$3 OR (count(*)=$3 AND r.owner_id>$4::text)
            ORDER BY r.owner_id IS NOT NULL,count(*) DESC,r.owner_id LIMIT $2",
            &[&org_id, &(PAGE_ROWS as i64 + 2), &runs, &owner]).await.map_err(db)?;
        let (mut total, mut members) = (Held::default(), Vec::new());
        for row in &rows {
            match row.get::<_, Option<String>>(0) {
                Some(user_id) => members.push(MemberHeld { user_id, display_name: row.get(1), held: held(row, 2) }),
                // Every sum of no rows is NULL.
                None if row.get::<_, i64>(7) > 0 => total = held(row, 2),
                None => {}
            }
        }
        let next = paging::cut(&mut members, |member| (member.held.runs, member.user_id.clone()));
        Ok(ExecutionCapacity { limits: limits_of(org_id), held: total, members, next })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_service_goes_to_whoever_may_run_work_in_its_workspace() {
        // Who runs the organization may without a seat, and a lesser seat
        // takes nothing from them.
        for seat in [None, Some(WorkspaceRole::Viewer)] {
            assert!(may_answer(Some(OrgRole::Owner), seat) && may_answer(Some(OrgRole::Admin), seat));
            assert!(!may_answer(Some(OrgRole::Member), seat));
        }
        assert!(may_answer(Some(OrgRole::Member), Some(WorkspaceRole::Member)));
        // A guest works here without belonging to the organization.
        assert!(!may_answer(None, Some(WorkspaceRole::Maintainer)));
    }

    #[test]
    fn what_is_held_is_one_flat_object() {
        let held = Held { charge: Charge { cpu_millis: 5, ..Default::default() }, runs: 2 };
        assert_eq!(
            serde_json::to_value(held).unwrap(),
            serde_json::json!({"cpuMillis": 5, "memoryMib": 0, "pids": 0, "storageMib": 0, "inodes": 0, "runs": 2})
        );
    }
}
