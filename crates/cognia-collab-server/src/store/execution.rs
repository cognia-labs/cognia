//! Durable admission for self-hosted runners. The plane owns the ceilings.
//! A timeout never implies the provider released its resources.
use super::{OrgRole, PgStore, StoreError, WorkspaceRole};
use serde::Deserialize;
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Charge {
    cpu_millis: i64,
    memory_mib: i64,
    pids: i64,
    storage_mib: i64,
    inodes: i64,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Limits {
    org: Charge,
    member: Charge,
    max_runs: i64,
    max_member_runs: i64,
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

async fn member_under_fence(
    tx: &deadpool_postgres::Transaction<'_>,
    org: &str,
    owner: &str,
) -> Result<String, StoreError> {
    // Use the same fence as membership and suspension writers before reading
    // standing. The transaction holds it through capacity check and consumption.
    tx.query_one(crate::standing::STANDING_CHANGE_LOCK_SQL, &[])
        .await
        .map_err(db)?;
    let role: String = tx
        .query_opt(
            "SELECT role FROM org_memberships
        WHERE org_id=$1 AND user_id=$2 AND paused_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id=$1)",
            &[&org, &owner],
        )
        .await
        .map_err(db)?
        .ok_or(StoreError::Forbidden)?
        .get(0);
    Ok(role)
}

async fn claim_partition(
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
            AND (state='active' OR membership_epoch >= $4 OR data_generation >= $5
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
        tx.query_opt("SELECT 1 FROM org_capacity_reservations r JOIN member_partitions p
            ON r.org_id=p.org_id AND r.owner_id=p.subject_id AND r.resource_generation=p.data_generation
            WHERE r.org_id=$1 AND r.owner_id=$2 AND r.host_id=$3 AND p.state<>'active'
            AND r.state NOT IN ('released','cancelled') LIMIT 1",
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
    let limits: std::collections::HashMap<String, Limits> =
        std::env::var("COLLAB_EXECUTION_LIMITS")
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .ok_or(StoreError::Forbidden)?;
    let bounds = limits.get(org).ok_or(StoreError::Forbidden)?;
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
        device_id: String,
        purpose: String,
        actions: std::collections::BTreeSet<cognia_tenant_auth::private_actions::PrivateAction>,
        ttl_seconds: i32,
    },
    Confirm {
        grant_id: String,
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
    ListOwn,
}

impl RunGrant {
    pub(crate) fn recipient(&self) -> Option<&str> {
        match self {
            Self::Check { recipient_id, .. } => Some(recipient_id),
            _ => None,
        }
    }
}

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
    tx.query_one(crate::standing::STANDING_CHANGE_LOCK_SQL, &[])
        .await
        .map_err(db)?;
    let output = match (host, request) {
        (None, RunGrant::ListOwn) => {
            let ids:Vec<String>=tx.query("SELECT operation_id FROM org_capacity_reservations
                WHERE org_id=$1 AND owner_id=$2 AND state='active' AND workspace_id IS NOT NULL ORDER BY created_at DESC LIMIT 500",
                &[&org,&actor]).await.map_err(db)?.iter().map(|r|r.get(0)).collect();
            json!({"runIds":ids})
        }
        (
            None,
            RunGrant::Issue {
                run_id,
                recipient_id,
                device_id,
                purpose,
                actions,
                ttl_seconds,
            },
        ) => {
            if !(1..=900).contains(&ttl_seconds)
                || actions.is_empty()
                || recipient_id == actor
                || device_id.trim().is_empty()
                || device_id.len() > 256
                || purpose.trim().is_empty()
                || purpose.len() > 512
                || !actions
                    .iter()
                    .all(|a| matches!(a, ReadPrivateContent | StopRun))
            {
                return Err(StoreError::Forbidden);
            }
            let grant = uuid::Uuid::new_v4().to_string();
            if tx.execute("INSERT INTO resource_grants
                (grant_id,org_id,owner_id,issuer_id,recipient_id,device_id,resource_kind,
                resource_id,resource_generation,actions,purpose,not_after)
                SELECT $1,$2,$3,$3,$4,$5,'run',$6,r.resource_generation,$7,$8,now()+make_interval(secs=>$9::int)
                FROM org_capacity_reservations r JOIN member_partitions p
                ON p.org_id=r.org_id AND p.subject_id=r.owner_id AND p.data_generation=r.resource_generation
                WHERE r.org_id=$2 AND r.owner_id=$3 AND r.operation_id=$6 AND r.state='active' AND p.state='active' AND r.workspace_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM org_memberships WHERE org_id=$2 AND user_id=$4 AND paused_at IS NULL)",
                &[&grant,&org,&actor,&recipient_id,&device_id,&run_id,&json!(actions),&purpose,&ttl_seconds])
                .await.map_err(db)? != 1 {return Err(StoreError::Forbidden);}
            json!({"grantId":grant})
        }
        (None, RunGrant::Confirm { grant_id }) => {
            if tx
                .execute(
                    "UPDATE resource_grants SET recipient_confirmed_at=now(),revision=revision+1
                WHERE org_id=$1 AND grant_id=$2 AND recipient_id=$3 AND resource_kind='run'
                AND revoked_at IS NULL AND not_after>now()",
                    &[&org, &grant_id, &actor],
                )
                .await
                .map_err(db)?
                != 1
            {
                return Err(StoreError::Forbidden);
            }
            json!({"confirmed":true})
        }
        (None, RunGrant::Revoke { grant_id }) => {
            if tx
                .execute(
                    "UPDATE resource_grants SET revoked_at=now(),revision=revision+1
                WHERE org_id=$1 AND grant_id=$2 AND owner_id=$3 AND resource_kind='run'",
                    &[&org, &grant_id, &actor],
                )
                .await
                .map_err(db)?
                != 1
            {
                return Err(StoreError::Forbidden);
            }
            json!({"revoked":true})
        }
        (
            Some(host),
            RunGrant::Check {
                owner_id,
                device_id,
                run_id,
                action,
                ..
            },
        ) => {
            if !matches!(action, ReadPrivateContent | StopRun) {
                return Err(StoreError::Forbidden);
            }
            let row=tx.query_opt("SELECT g.grant_id,g.resource_generation,g.actions,
                floor(extract(epoch from g.not_after)*1000)::bigint
                FROM resource_grants g JOIN org_capacity_reservations r
                  ON g.org_id=r.org_id AND g.owner_id=r.owner_id AND g.resource_id=r.operation_id
                  AND g.resource_generation=r.resource_generation
                JOIN member_partitions p ON p.org_id=r.org_id AND p.subject_id=r.owner_id
                  AND p.data_generation=r.resource_generation
                WHERE g.org_id=$1 AND g.owner_id=$2 AND g.issuer_id=$2 AND g.resource_id=$3 AND g.resource_kind='run'
                  AND g.recipient_id=$4 AND g.device_id=$5 AND r.host_id=$6 AND r.state='active' AND p.state='active' AND r.workspace_id IS NOT NULL
                  AND g.actions @> $7 AND g.recipient_confirmed_at IS NOT NULL AND g.revoked_at IS NULL
                  AND g.not_after>clock_timestamp() AND NOT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id=$1)
                  AND (SELECT count(*) FROM org_memberships WHERE org_id=$1 AND user_id IN ($2,$4) AND paused_at IS NULL)=2
                ORDER BY g.not_after DESC LIMIT 1",
                &[&org,&owner_id,&run_id,&actor,&device_id,&host,&json!([action])])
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
