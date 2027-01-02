//! Durable admission for self-hosted runners. The plane owns the ceilings.
//! A timeout never implies the provider released its resources.
use super::{OrgRole, PgStore, StoreError, WorkspaceRole};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    owner_id: String,
    operation_id: String,
    request_digest: String,
    workspace_id: Option<String>,
    partition_id: Option<String>,
    version: Option<(i64, i64)>,
    charge: Option<Charge>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Charge {
    pub cpu_millis: i64,
    pub memory_mib: i64,
    pub pids: i64,
    pub storage_mib: i64,
    pub inodes: i64,
}

impl Charge {
    fn amounts(&self) -> [i64; 5] {
        [
            self.cpu_millis,
            self.memory_mib,
            self.pids,
            self.storage_mib,
            self.inodes,
        ]
    }
}

/// What the operator lets one organization hold at a time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub org: Charge,
    pub member: Charge,
    pub max_runs: i64,
    pub max_member_runs: i64,
}

/// `None` admits nothing: an organization without limits runs nothing here.
pub(super) fn limits_of(org: &str) -> Option<Limits> {
    let raw = std::env::var("COLLAB_EXECUTION_LIMITS").ok()?;
    let mut limits: std::collections::HashMap<String, Limits> = serde_json::from_str(&raw).ok()?;
    limits.remove(org)
}

fn conflict() -> StoreError {
    StoreError::Conflict(json!({"code":"execution_capacity_conflict"}))
}

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

fn fits(used: &[i64], demand: &Charge, limit: &Charge, max_runs: i64) -> bool {
    used.len() == 6
        && used[5] < max_runs
        && demand
            .amounts()
            .into_iter()
            .zip(limit.amounts())
            .zip(used)
            .all(|((n, cap), used)| n > 0 && *used >= 0 && n <= cap && *used <= cap - n)
}

const USAGE: &str = "SELECT ARRAY[
    coalesce(sum(cpu_millis),0)::bigint, coalesce(sum(memory_mib),0)::bigint,
    coalesce(sum(pids),0)::bigint, coalesce(sum(storage_mib),0)::bigint,
    coalesce(sum(inodes),0)::bigint, count(*)]
  FROM org_capacity_reservations WHERE org_id=$1 AND ($2::text IS NULL OR owner_id=$2)
    AND state NOT IN ('released','cancelled')";

const RELEASE: &str = "UPDATE org_capacity_reservations
  SET state='released', cost_cents_settled=0, revision=revision+1, updated_at=now()
  WHERE org_id=$1 AND owner_id=$2 AND host_id=$3 AND operation_id=$4 AND request_digest=$5
    AND provider_account_ref='self-hosted' AND cost_cents_reserved=0 AND state='active'";

const PERMIT: &str = "INSERT INTO execution_permits
  (permit_id,org_id,subject_id,actor_id,data_generation,host_id,operation_id,request_digest,
   auth_revision,expires_at,consumed_at)
  VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,now()+interval '10 seconds',now())
  ON CONFLICT DO NOTHING";

const RESERVE: &str = "INSERT INTO org_capacity_reservations
  (reservation_id,org_id,owner_id,host_id,pool_id,provider_account_ref,operation_id,request_digest,
   resource_generation,traffic_class,cpu_millis,memory_mib,pids,storage_mib,inodes,billing_period,state,deadline_at,workspace_id)
  VALUES ($1,$2,$3,$4,$4,'self-hosted',$5,$6,$7,'interactive',$8,$9,$10,$11,$12,
          to_char(now() at time zone 'UTC','YYYY-MM'),'active',now()+interval '30 seconds',$13)";

fn partition_key(org: &str, user: &str) -> String {
    use sha2::Digest;
    let key = hex::encode(sha2::Sha256::digest(format!("{org}\0{user}")));
    format!("pb_{}", &key[..24])
}

pub(super) async fn member_under_fence(
    tx: &deadpool_postgres::Transaction<'_>,
    org: &str,
    owner: &str,
) -> Result<String, StoreError> {
    fenced_role(tx, org, owner)
        .await?
        .ok_or(StoreError::Forbidden)
}

async fn fenced_role(
    tx: &deadpool_postgres::Transaction<'_>,
    org: &str,
    owner: &str,
) -> Result<Option<String>, StoreError> {
    // Use the same fence as membership and suspension writers before reading
    // standing. The transaction holds it through capacity check and consumption.
    tx.query_one(crate::standing::STANDING_CHANGE_LOCK_SQL, &[])
        .await
        .map_err(db)?;
    let role = tx
        .query_opt(
            "SELECT role FROM org_memberships
        WHERE org_id=$1 AND user_id=$2 AND paused_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id=$1)",
            &[&org, &owner],
        )
        .await
        .map_err(db)?
        .map(|row| row.get(0));
    Ok(role)
}

pub(super) async fn claim_partition(
    tx: &deadpool_postgres::Transaction<'_>,
    org: &str,
    owner: &str,
    host: &str,
    requested: Option<(i64, i64)>,
) -> Result<tokio_postgres::Row, StoreError> {
    let partition = partition_key(org, owner);
    // A returning member must prove both counters advanced on the same
    // physical home. Never promote an old volume or an unversioned retry.
    let (epoch, generation) = requested.unwrap_or((1, 1));
    if epoch <= 0 || generation <= 0 {
        return Err(StoreError::Forbidden);
    }
    tx.execute(
        "INSERT INTO member_partitions
        (org_id,subject_id,partition_id,membership_epoch,data_generation,home_host_id,state)
        SELECT $1,$2,$3,$4,$5,$6,'active' WHERE NOT EXISTS
        (SELECT 1 FROM member_partitions WHERE org_id=$1 AND subject_id=$2
            AND (state IN ('active','purging') OR membership_epoch >= $4 OR data_generation >= $5
                OR home_host_id <> $6 OR partition_id <> $3))
        AND NOT EXISTS (SELECT 1 FROM org_capacity_reservations
            WHERE org_id=$1 AND owner_id=$2 AND state NOT IN ('released','cancelled'))",
        &[&org, &owner, &partition, &epoch, &generation, &host],
    )
    .await
    .map_err(db)?;
    tx.query_opt("SELECT membership_epoch,data_generation,home_host_id,revision
        FROM member_partitions WHERE org_id=$1 AND subject_id=$2 AND partition_id=$3 AND state='active' FOR UPDATE",
        &[&org,&owner,&partition]).await.map_err(db)?.ok_or(StoreError::Forbidden)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartitionCheck {
    owner_id: String,
    version: Option<(i64, i64)>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartitionPurge {
    owner_id: String,
    version: (i64, i64),
    phase: PurgePhase,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PurgePhase {
    Check,
    Begin,
    Resume,
    Complete,
}

pub(super) async fn purge_partition(
    store: &PgStore,
    org: &str,
    host: &str,
    request: PartitionPurge,
) -> Result<&'static str, StoreError> {
    let owner = &request.owner_id;
    let (epoch, generation) = request.version;
    let mut client = store.client().await?;
    let tx = store.scoped(&mut client, org).await?;
    let member = fenced_role(&tx, org, owner).await?.is_some();
    let row = tx
        .query_opt(
            "SELECT state, deletion_confirmed_at IS NOT NULL FROM member_partitions
             WHERE org_id=$1 AND subject_id=$2 AND membership_epoch=$3 AND data_generation=$4
               AND home_host_id=$5 AND partition_id=$6 FOR UPDATE",
            &[
                &org,
                owner,
                &epoch,
                &generation,
                &host,
                &partition_key(org, owner),
            ],
        )
        .await
        .map_err(db)?
        .ok_or(StoreError::Forbidden)?;
    // Only a current member can enter purge. Once authorized, the same home must
    // be able to finish after removal or a lost acknowledgement (ADR-0253 §6).
    use PurgePhase::{Begin, Check, Complete, Resume};
    let (state, changed) = match (request.phase, row.get::<_, &str>(0), row.get::<_, bool>(1)) {
        (phase @ (Check | Begin | Resume), "active", false) if member => {
            let busy: bool = tx
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM org_capacity_reservations
                         WHERE org_id=$1 AND owner_id=$2 AND state NOT IN ('released','cancelled'))
                     OR EXISTS (SELECT 1 FROM member_desktop_allocations
                         WHERE org_id=$1 AND owner_id=$2 AND state <> 'settled')",
                    &[&org, owner],
                )
                .await
                .map_err(db)?
                .get(0);
            if busy {
                return Err(StoreError::Refused("person_brain_busy"));
            }
            if matches!(phase, Check) {
                ("active", false)
            } else {
                ("purging", true)
            }
        }
        (Resume, "quarantined", false) => ("quarantined", false),
        (Begin | Resume, "purging", false) => ("purging", false),
        (Complete, "purging", false) => ("purged", true),
        (Begin | Resume | Complete, "purged", true) => ("purged", false),
        _ => return Err(StoreError::Forbidden),
    };
    if changed {
        tx.query_one(
            "UPDATE member_partitions SET state=$5, revision=revision+1, updated_at=now(),
                 deletion_confirmed_at=CASE WHEN $5='purged' THEN now() END
             WHERE org_id=$1 AND subject_id=$2 AND membership_epoch=$3 AND data_generation=$4
             RETURNING revision",
            &[&org, owner, &epoch, &generation, &state],
        )
        .await
        .map_err(db)?;
    }
    tx.commit().await.map_err(db)?;
    Ok(state)
}

/// A missed offboarding event cannot be repaired by checking only today's
/// membership. Bind the generation before any brain can access its data and
/// check it again on every renewal. Only a known retired generation may cause
/// quarantine. A missing backend or a different home must never do that.
pub(super) async fn partition_current(
    store: &PgStore,
    org: &str,
    host: &str,
    check: PartitionCheck,
) -> Result<bool, StoreError> {
    let mut client = store.client().await?;
    let tx = store.scoped(&mut client, org).await?;
    let owner = &check.owner_id;
    member_under_fence(&tx, org, owner).await?;
    let current = if let Some(version) = check.version {
        if tx
            .query_opt(
                "SELECT 1 FROM member_partitions WHERE org_id=$1 AND subject_id=$2
            AND state <> 'active' AND (membership_epoch >= $3 OR data_generation >= $4) LIMIT 1",
                &[&org, owner, &version.0, &version.1],
            )
            .await
            .map_err(db)?
            .is_some()
        {
            false
        } else {
            let row = claim_partition(&tx, org, owner, host, Some(version)).await?;
            if row.get::<_, String>(2) != host
                || (row.get::<_, i64>(0), row.get::<_, i64>(1)) != version
            {
                return Err(StoreError::Forbidden);
            }
            true
        }
    } else {
        // A workspace-only device may have no local brain. The old run must
        // stop and be physically settled before a new generation can launch.
        tx.query_opt("SELECT 1 FROM member_partitions p WHERE p.org_id=$1 AND p.subject_id=$2
            AND p.state<>'active' AND (p.state='purging' OR EXISTS (
                SELECT 1 FROM org_capacity_reservations r WHERE r.org_id=p.org_id AND r.owner_id=p.subject_id
                AND r.resource_generation=p.data_generation AND r.host_id=$3
                AND r.state NOT IN ('released','cancelled'))) LIMIT 1",
            &[&org,owner,&host]).await.map_err(db)?.is_none()
    };
    tx.commit().await.map_err(db)?;
    Ok(current)
}

pub(super) async fn apply(
    store: &PgStore,
    org: &str,
    host: &str,
    request: Request,
    release: bool,
) -> Result<Value, StoreError> {
    let owner = &request.owner_id;
    let op = &request.operation_id;
    let digest = &request.request_digest;
    if uuid::Uuid::parse_str(op).is_err()
        || owner.is_empty()
        || digest.len() > 128
        || digest.is_empty()
    {
        return Err(StoreError::Forbidden);
    }
    let mut client = store.client().await?;
    let tx = store.scoped(&mut client, org).await?;
    if release {
        // A late commit cannot pass a cancellation, even if the Host lost
        // the HTTP response before the database acquired its fence.
        tx.query_one(crate::standing::STANDING_CHANGE_LOCK_SQL, &[])
            .await
            .map_err(db)?;
        // Scoping by host + owner + operation + digest makes delayed retries harmless.
        let keys: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&org, owner, &host, op, digest];
        if tx.execute(RELEASE, keys).await.map_err(db)? == 0
            && tx.query_opt("SELECT 1 FROM org_capacity_reservations
                WHERE org_id=$1 AND owner_id=$2 AND host_id=$3 AND operation_id=$4 AND request_digest=$5
                AND provider_account_ref='self-hosted' AND cost_cents_settled=0 AND state='released'",
                keys).await.map_err(db)?.is_none() {
            if tx.query_opt("SELECT 1 FROM org_capacity_reservations
                WHERE org_id=$1 AND owner_id=$2 AND operation_id=$3", &[&org,owner,op])
                .await.map_err(db)?.is_some() {
                return Err(StoreError::Forbidden);
            }
            tx.execute("INSERT INTO execution_cancellations(org_id,owner_id,host_id,operation_id,request_digest)
                VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", keys).await.map_err(db)?;
            if tx.query_opt("SELECT 1 FROM execution_cancellations WHERE org_id=$1 AND owner_id=$2
                AND host_id=$3 AND operation_id=$4 AND request_digest=$5", keys).await.map_err(db)?.is_none() {
                return Err(StoreError::Forbidden);
            }
        }
        tx.commit().await.map_err(db)?;
        return Ok(json!({"settled":true}));
    }
    let bounds = limits_of(org).ok_or(StoreError::Forbidden)?;
    let charge = request.charge.ok_or(StoreError::Forbidden)?;
    if request.partition_id.as_deref() != Some(partition_key(org, owner).as_str()) {
        return Err(StoreError::Forbidden);
    }
    let role = member_under_fence(&tx, org, owner).await?;
    if tx.query_opt("SELECT 1 FROM execution_cancellations WHERE org_id=$1 AND owner_id=$2 AND operation_id=$3",
        &[&org,owner,op]).await.map_err(db)?.is_some() {
        return Err(conflict());
    }
    let org_role = OrgRole::parse(&role).map_err(|_| StoreError::Forbidden)?;
    if let Some(workspace) = &request.workspace_id {
        let role = tx.query_opt("SELECT role FROM unpaused_workspace_memberships
            WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3 AND (expires_at IS NULL OR expires_at > $4)",
            &[&org, workspace, owner, &super::wall_clock_ms()]).await.map_err(db)?
            .map(|row| WorkspaceRole::parse(row.get::<_,String>(0).as_str()).map_err(|_| StoreError::Forbidden)).transpose()?;
        if !cognia_tenant_auth::actions::actions_for(Some(org_role), role)
            .contains(&cognia_tenant_auth::actions::Action::ExecutionRequest)
        {
            return Err(StoreError::Forbidden);
        }
    } else if request.version.is_none() {
        return Err(StoreError::Forbidden);
    }
    let row = claim_partition(&tx, org, owner, host, request.version).await?;
    let version = (row.get::<_, i64>(0), row.get::<_, i64>(1));
    if request.version.is_some_and(|v| v != version)
        || (request.workspace_id.is_none() && row.get::<_, String>(2) != host)
    {
        return Err(StoreError::Forbidden);
    }
    for (subject, limit, runs) in [
        (None, &bounds.org, bounds.max_runs),
        (Some(owner.as_str()), &bounds.member, bounds.max_member_runs),
    ] {
        let used: Vec<i64> = tx
            .query_one(USAGE, &[&org, &subject])
            .await
            .map_err(db)?
            .get(0);
        if !fits(&used, &charge, limit, runs) {
            return Err(conflict());
        }
    }
    let permit = uuid::Uuid::new_v4().to_string();
    let revision: i64 = row.get(3);
    if tx
        .execute(
            PERMIT,
            &[
                &permit, &org, owner, &version.1, &host, op, digest, &revision,
            ],
        )
        .await
        .map_err(db)?
        != 1
    {
        return Err(conflict());
    }
    tx.execute(
        RESERVE,
        &[
            &permit,
            &org,
            owner,
            &host,
            op,
            digest,
            &version.1,
            &charge.cpu_millis,
            &charge.memory_mib,
            &charge.pids,
            &charge.storage_mib,
            &charge.inodes,
            &request.workspace_id,
        ],
    )
    .await
    .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(json!({"permitId":permit,"hostId":host,"requestDigest":digest}))
}

/// Public requests use the authenticated grant subject. Only a scoped Host
/// can query the effective actions for a verified device at dispatch time.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RunGrant {
    Issue {
        run_id: String,
        recipient_id: String,
        purpose: String,
        actions: std::collections::BTreeSet<cognia_tenant_auth::private_actions::PrivateAction>,
        ttl_seconds: i32,
    },
    /// Only its recipient knows which device they will use, so they name it
    /// here. Confirming again moves the grant to another device.
    Confirm {
        grant_id: String,
        device_id: String,
    },
    Revoke {
        grant_id: String,
    },
    Check {
        run_id: String,
        owner_id: String,
        recipient_id: String,
        device_id: String,
        action: cognia_tenant_auth::private_actions::PrivateAction,
    },
    /// The caller's own active runs, and every live grant they gave or got:
    /// in one workspace, or anywhere in the organization.
    List {
        #[serde(skip)]
        workspace_id: Option<String>,
    },
}

impl RunGrant {
    pub(crate) fn recipient(&self) -> Option<&str> {
        match self {
            Self::Check { recipient_id, .. } => Some(recipient_id),
            _ => None,
        }
    }
}

/// A grant that still opens its run: neither ended nor outlived by it.
const LIVE_GRANT: &str = "resource_grants g JOIN org_capacity_reservations r
      ON g.org_id=r.org_id AND g.owner_id=r.owner_id AND g.resource_id=r.operation_id
      AND g.resource_generation=r.resource_generation
    JOIN member_partitions p ON p.org_id=r.org_id AND p.subject_id=r.owner_id
      AND p.data_generation=r.resource_generation
    WHERE g.org_id=$1 AND g.issuer_id=g.owner_id AND g.resource_kind='run'
      AND g.revoked_at IS NULL AND g.not_after>clock_timestamp()
      AND r.state='active' AND r.workspace_id IS NOT NULL AND p.state='active'";

/// Takes no fence shared with other organizations. A check and a listing are
/// one statement each, so they answer as of one moment. Confirming and
/// revoking update the grant row that withdrawing standing also updates, and
/// issuing holds the two memberships that withdrawing locks first.
pub(super) async fn run_grant(
    store: &PgStore,
    org: &str,
    actor: &str,
    host: Option<&str>,
    request: RunGrant,
) -> Result<Value, StoreError> {
    use cognia_tenant_auth::private_actions::PrivateAction::{ReadPrivateContent, StopRun};
    let mut client = store.client().await?;
    let tx = store.scoped(&mut client, org).await?;
    let output = match (host, request) {
        (None, RunGrant::List { workspace_id }) => {
            let runs: Vec<Value> = tx.query("SELECT operation_id,workspace_id,host_id,
                    floor(extract(epoch from created_at)*1000)::bigint
                FROM org_capacity_reservations WHERE org_id=$1 AND owner_id=$2 AND state='active'
                AND workspace_id IS NOT NULL AND ($3::text IS NULL OR workspace_id=$3)
                ORDER BY created_at DESC,operation_id LIMIT 500",
                &[&org, &actor, &workspace_id]).await.map_err(db)?.iter().map(|row| json!({
                    "runId":row.get::<_,String>(0),"workspaceId":row.get::<_,String>(1),
                    "hostId":row.get::<_,String>(2),"startedAt":row.get::<_,i64>(3)})).collect();
            let grants: Vec<Value> = tx.query(&format!("SELECT g.grant_id,g.owner_id=$2,r.operation_id,r.workspace_id,r.host_id,
                    CASE WHEN g.owner_id=$2 THEN g.recipient_id ELSE g.owner_id END,
                    (SELECT display_name FROM users WHERE id=CASE WHEN g.owner_id=$2 THEN g.recipient_id ELSE g.owner_id END),g.actions,g.purpose,floor(extract(epoch from g.not_after)*1000)::bigint,
                    floor(extract(epoch from g.recipient_confirmed_at)*1000)::bigint,
                    CASE WHEN g.recipient_id=$2 THEN g.device_id END
                FROM {LIVE_GRANT} AND $2 IN (g.owner_id,g.recipient_id) AND ($3::text IS NULL OR r.workspace_id=$3)
                ORDER BY g.not_after,g.grant_id LIMIT 500"),
                &[&org, &actor, &workspace_id]).await.map_err(db)?.iter().map(|row| json!({
                    "grantId":row.get::<_,String>(0),
                    "direction":if row.get::<_,bool>(1) {"outgoing"} else {"incoming"},
                    "runId":row.get::<_,String>(2),"workspaceId":row.get::<_,String>(3),"hostId":row.get::<_,String>(4),
                    "counterpartyId":row.get::<_,String>(5),"counterpartyName":row.get::<_,Option<String>>(6).unwrap_or_default(),
                    "actions":row.get::<_,Value>(7),"purpose":row.get::<_,String>(8),"notAfter":row.get::<_,i64>(9),
                    "confirmedAt":row.get::<_,Option<i64>>(10),"deviceId":row.get::<_,Option<String>>(11)})).collect();
            json!({"runs":runs,"grants":grants})
        }
        (None, RunGrant::Issue { run_id, recipient_id, purpose, actions, ttl_seconds }) => {
            if !(1..=900).contains(&ttl_seconds)
                || actions.is_empty()
                || recipient_id == actor
                || purpose.trim().is_empty()
                || purpose.len() > 512
                || !actions.iter().all(|a| matches!(a, ReadPrivateContent | StopRun))
            {
                return Err(StoreError::Forbidden);
            }
            // Withdrawing standing locks these rows before it revokes grants,
            // so a grant is either seen by it or refused here.
            let people = tx.query("SELECT user_id,role FROM org_memberships
                WHERE org_id=$1 AND user_id IN ($2,$3) AND paused_at IS NULL ORDER BY user_id FOR SHARE",
                &[&org, &actor, &recipient_id]).await.map_err(db)?;
            let role = |user: &str| people.iter().find(|row| row.get::<_,String>(0) == user).map(|row| row.get::<_,String>(1));
            if role(actor).is_none() {
                return Err(StoreError::Forbidden);
            }
            let role = role(&recipient_id).ok_or(StoreError::Refused("recipient_ineligible"))?;
            let run = tx.query_opt("SELECT r.resource_generation,r.workspace_id
                FROM org_capacity_reservations r JOIN member_partitions p
                ON p.org_id=r.org_id AND p.subject_id=r.owner_id AND p.data_generation=r.resource_generation
                WHERE r.org_id=$1 AND r.owner_id=$2 AND r.operation_id=$3 AND r.state='active' AND p.state='active'
                AND r.workspace_id IS NOT NULL",
                &[&org, &actor, &run_id]).await.map_err(db)?.ok_or(StoreError::Refused("run_ended"))?;
            let workspace: String = run.get(1);
            // The Host admits nobody who cannot open the run's workspace.
            if !matches!(role.as_str(), "owner" | "admin") && tx.query_opt("SELECT 1 FROM unpaused_workspace_memberships
                WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3 AND (expires_at IS NULL OR expires_at > $4)",
                &[&org, &workspace, &recipient_id, &super::wall_clock_ms()]).await.map_err(db)?.is_none() {
                return Err(StoreError::Refused("recipient_ineligible"));
            }
            let grant = uuid::Uuid::new_v4().to_string();
            tx.execute("INSERT INTO resource_grants
                (grant_id,org_id,owner_id,issuer_id,recipient_id,resource_kind,
                resource_id,resource_generation,actions,purpose,not_after)
                VALUES ($1,$2,$3,$3,$4,'run',$5,$6,$7,$8,now()+make_interval(secs=>$9::int))",
                &[&grant, &org, &actor, &recipient_id, &run_id, &run.get::<_,i64>(0), &json!(actions), &purpose.trim(), &ttl_seconds])
                .await.map_err(db)?;
            json!({"grantId":grant,"ownerId":actor,"recipientId":recipient_id,"workspaceId":workspace})
        }
        (None, RunGrant::Confirm { grant_id, device_id }) => {
            if device_id.trim().is_empty() || device_id.len() > 256 {
                return Err(StoreError::Forbidden);
            }
            let row = tx.query_opt("UPDATE resource_grants SET recipient_confirmed_at=now(),device_id=$4,revision=revision+1
                WHERE org_id=$1 AND grant_id=$2 AND recipient_id=$3 AND resource_kind='run'
                AND revoked_at IS NULL AND not_after>now() RETURNING owner_id",
                &[&org, &grant_id, &actor, &device_id]).await.map_err(db)?.ok_or(StoreError::Refused("run_grant_ended"))?;
            json!({"grantId":grant_id,"ownerId":row.get::<_,String>(0),"recipientId":actor})
        }
        // Either side may end it. Ending it twice is ending it.
        (None, RunGrant::Revoke { grant_id }) => {
            let row = tx.query_opt("UPDATE resource_grants SET revoked_at=coalesce(revoked_at,now()),revision=revision+1
                WHERE org_id=$1 AND grant_id=$2 AND $3 IN (owner_id,recipient_id) AND resource_kind='run'
                RETURNING owner_id,recipient_id",
                &[&org, &grant_id, &actor]).await.map_err(db)?.ok_or(StoreError::Forbidden)?;
            json!({"grantId":grant_id,"ownerId":row.get::<_,String>(0),"recipientId":row.get::<_,String>(1)})
        }
        (Some(host), RunGrant::Check { owner_id, device_id, run_id, action, .. }) => {
            if !matches!(action, ReadPrivateContent | StopRun) {
                return Err(StoreError::Forbidden);
            }
            let row = tx.query_opt(&format!("SELECT g.grant_id,g.resource_generation,g.actions,
                floor(extract(epoch from g.not_after)*1000)::bigint FROM {LIVE_GRANT}
                  AND g.owner_id=$2 AND g.resource_id=$3 AND g.recipient_id=$4 AND g.device_id=$5 AND r.host_id=$6
                  AND g.actions @> $7 AND g.recipient_confirmed_at IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id=$1)
                  AND (SELECT count(*) FROM org_memberships WHERE org_id=$1 AND user_id IN ($2,$4) AND paused_at IS NULL)=2
                ORDER BY g.not_after DESC LIMIT 1"),
                &[&org, &owner_id, &run_id, &actor, &device_id, &host, &json!([action])])
                .await.map_err(db)?.ok_or(StoreError::Forbidden)?;
            json!({"grantId":row.get::<_,String>(0),"orgId":org,"issuerUserId":owner_id,
                "recipientUserId":actor,"recipientDeviceId":device_id,"resourceId":run_id,
                "resourceGeneration":row.get::<_,i64>(1),"actions":row.get::<_,Value>(2),
                "notAfterMs":row.get::<_,i64>(3),"recipientConfirmed":true,"revoked":false,"ownerOnlineConsent":false})
        }
        _ => return Err(StoreError::Forbidden),
    };
    tx.commit().await.map_err(db)?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partition_purge_requires_an_exact_version_and_a_known_phase() {
        let request = json!({"ownerId": "member", "version": [1, 2], "phase": "begin"});
        let parsed = serde_json::from_value::<PartitionPurge>(request.clone()).unwrap();
        assert_eq!(parsed.version, (1, 2));
        assert!(matches!(parsed.phase, PurgePhase::Begin));
        for (field, value) in [
            ("phase", json!("purged")),
            ("version", Value::Null),
            ("version", json!([1])),
            ("version", json!([1, 2, 3])),
            ("hostId", json!("in-body")),
        ] {
            let mut malformed = request.clone();
            malformed[field] = value;
            assert!(serde_json::from_value::<PartitionPurge>(malformed).is_err());
        }
    }

    #[test]
    fn every_dimension_and_active_count_is_bounded_without_overflow() {
        let demand = Charge {
            cpu_millis: 1,
            memory_mib: 1,
            pids: 1,
            storage_mib: 1,
            inodes: 1,
        };
        let cap = Charge {
            cpu_millis: 2,
            memory_mib: 2,
            pids: 2,
            storage_mib: 2,
            inodes: 2,
        };
        assert!(fits(&[1; 6], &demand, &cap, 2));
        for i in 0..6 {
            let mut used = [0; 6];
            used[i] = i64::MAX;
            assert!(!fits(&used, &demand, &cap, 2));
        }
    }
}
