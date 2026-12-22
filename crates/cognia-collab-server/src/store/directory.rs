//! Both backends validate one plan before applying the directory update.
//! The stored mapping is the last committed set of directory-owned seats.
use super::*;
use crate::{
    scim::{Directory, User},
    standing::StandingChangeKind,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub user: String,
    pub workspaces: Vec<String>,
    pub removed: Vec<String>,
    pub withdraw: bool,
    pub operation: &'static str,
    #[serde(skip)]
    pub sessions: Vec<String>,
    #[serde(skip)]
    audit: Vec<AuthorizationAuditEvent>,
    pub updates: BTreeMap<String, Option<WorkspaceRole>>,
}
pub fn fingerprint(next: &Directory, changes: &[Change]) -> String {
    crate::api::sha256_hex(&serde_json::json!([next, changes]).to_string())
}

fn confirm(
    ctx: &AuthorizationContext,
    next: &Directory,
    changes: &[Change],
) -> Result<(), StoreError> {
    if let Some(expected) = ctx.source["confirmedPlan"].as_str() {
        if expected != fingerprint(next, changes) {
            return Err(StoreError::Refused("directory_plan_changed"));
        }
    }
    Ok(())
}
#[async_trait]
pub trait DirectoryStore: Send + Sync {
    async fn directory(&self, org: &str) -> Result<Directory, StoreError>;
    #[allow(clippy::too_many_arguments)]
    async fn apply_directory(
        &self,
        org: &str,
        tenant: &str,
        old: &Directory,
        next: &Directory,
        ctx: &AuthorizationContext,
        all: bool,
        preview: bool,
    ) -> Result<Vec<Change>, StoreError>;
}
#[derive(Default)]
struct Person {
    role: Option<OrgRole>,
    paused: bool,
    seats: BTreeMap<String, (WorkspaceRole, Option<i64>)>,
    name: Option<String>,
}
fn plan(
    org: &str,
    uid: &str,
    row: Person,
    old: Option<&User>,
    new: Option<&User>,
    ctx: &AuthorizationContext,
) -> Result<Option<Change>, StoreError> {
    if row.role.is_some_and(OrgRole::can_traverse_workspaces) || uid == ctx.actor_user_id {
        return Err(StoreError::Refused("protected_directory_member"));
    }
    let mut c = Change {
        user: uid.into(),
        ..Default::default()
    };
    let mut affected: BTreeSet<String> = row.seats.keys().cloned().collect();
    let event = |action: &str| {
        membership_audit_event(
            org,
            None,
            uid,
            action,
            row.role.map(|r| r.as_str().into()),
            new.map(|_| "member".into()),
            ctx.clone(),
        )
    };
    let Some(u) = new else {
        if row.role.is_none() && row.seats.is_empty() {
            return Ok(None);
        }
        c.withdraw = true;
        c.operation = "offboard";
        c.audit.push(event("org.member.offboarded"));
        c.workspaces = affected.into_iter().collect();
        return Ok(Some(c));
    };
    c.operation = "update";
    if row.role.is_none() {
        c.operation = "join";
        c.audit.push(event("org.member.changed"));
    } else if row.name.as_deref() != Some(u.display.as_str()) || old.is_none() {
        c.audit.push(event("directory.user.updated"));
    }
    // Directory reactivation must never undo a separate manual pause.
    if row.paused && old.is_none_or(|u| u.active) {
        return Err(StoreError::Refused("manual_pause"));
    }
    if row.paused == u.active {
        c.withdraw = !u.active;
        c.operation = if u.active { "resume" } else { "pause" };
        c.audit.push(pause_event(
            org,
            uid,
            OrgRole::Member,
            !u.active,
            ctx.clone(),
        ));
    }
    let previous = old.map(|u| &u.seats);
    let keys: BTreeSet<_> = previous
        .into_iter()
        .flat_map(|s| s.keys())
        .chain(u.seats.keys())
        .collect();
    for w in keys {
        let prior = previous.and_then(|s| s.get(w));
        let target = u.seats.get(w).copied();
        let existing = row.seats.get(w);
        // Manual assignments are never silently converted to directory ownership.
        if existing.is_some_and(|(_, end)| end.is_some() || prior.is_none()) {
            return Err(StoreError::Refused("manual_seat_conflict"));
        }
        let current = existing.map(|(r, _)| *r);
        if current == target {
            continue;
        }
        affected.insert(w.clone());
        c.updates.insert(w.clone(), target);
        if current.is_some_and(|r| target.is_none_or(|new| new > r)) {
            c.removed.push(w.clone());
        }
        c.audit.push(membership_audit_event(
            org,
            Some(w.clone()),
            uid,
            if target.is_none() {
                "workspace.member.removed"
            } else {
                "workspace.member.changed"
            },
            current.map(|r| r.as_str().into()),
            target.map(|r| r.as_str().into()),
            ctx.clone(),
        ));
    }
    if c.audit.is_empty() {
        return Ok(None);
    }
    c.workspaces = affected.into_iter().collect();
    Ok(Some(c))
}
fn next_version(old: &Directory, new: &Directory) -> Directory {
    let mut result = new.clone();
    result.revision = old.revision + 1;
    result
}

#[async_trait]
impl DirectoryStore for InMemoryStore {
    async fn directory(&self, org: &str) -> Result<Directory, StoreError> {
        Ok(self
            .tables
            .read()
            .directories
            .get(org)
            .cloned()
            .unwrap_or_default())
    }
    async fn apply_directory(
        &self,
        org: &str,
        tenant: &str,
        old: &Directory,
        next: &Directory,
        ctx: &AuthorizationContext,
        all: bool,
        preview: bool,
    ) -> Result<Vec<Change>, StoreError> {
        let mut t = self.tables.write();
        if t.directories.get(org).map_or(0, |d| d.revision) != old.revision {
            return Err(StoreError::Conflict(serde_json::Value::Null));
        }
        if !t
            .active_org_role(org, &ctx.actor_user_id)
            .is_some_and(OrgRole::can_traverse_workspaces)
            || t.org_logto_ids.get(org).map(String::as_str) != Some(tenant)
            || t.standing.suspended(org)
        {
            return Err(StoreError::Forbidden);
        }
        let mut changes = Vec::new();
        for uid in old.impacted(next, all) {
            let key = (org.to_owned(), uid.clone());
            let row = Person {
                role: t.org_memberships.get(&key).copied(),
                paused: t.member_paused(org, &uid),
                name: t.users.get(&uid).cloned(),
                seats: t
                    .workspace_memberships
                    .iter()
                    .filter(|((o, _, u), _)| o == org && *u == uid)
                    .map(|(k, r)| (k.1.clone(), (*r, t.seat_expiry.get(k).copied())))
                    .collect(),
            };
            if let Some(c) = plan(
                org,
                &uid,
                row,
                old.users.get(&uid),
                next.users.get(&uid),
                ctx,
            )? {
                for (w, _) in c.updates.iter().filter(|(_, r)| r.is_some()) {
                    if !t.workspaces.contains_key(&(org.into(), w.clone())) {
                        return Err(StoreError::NotFound);
                    }
                    memory_workspace_writable(&t, org, w)?;
                }
                changes.push(c);
            }
        }
        confirm(ctx, next, &changes)?;
        if preview {
            return Ok(changes);
        }
        for c in &mut changes {
            let uid = &c.user;
            let key = (org.to_owned(), uid.clone());
            if let Some(u) = next.users.get(uid) {
                t.users.insert(uid.clone(), u.display.clone());
                t.external_identities.insert(
                    (
                        org.into(),
                        "logto".into(),
                        tenant.into(),
                        u.external.clone(),
                    ),
                    uid.clone(),
                );
                t.org_memberships.insert(key.clone(), OrgRole::Member);
                if u.active {
                    t.paused_members.remove(&key);
                } else {
                    t.paused_members.entry(key).or_insert(ctx.now);
                }
                for (w, r) in &c.updates {
                    let k = (org.into(), w.clone(), uid.clone());
                    if let Some(r) = r {
                        t.workspace_memberships.insert(k, *r);
                    } else {
                        t.workspace_memberships.remove(&k);
                    }
                }
            } else {
                t.org_memberships.remove(&key);
                t.paused_members.remove(&key);
                t.workspace_memberships
                    .retain(|(o, _, u), _| o != org || u != uid);
                t.seat_expiry.retain(|(o, _, u), _| o != org || u != uid);
            }
            if c.withdraw {
                c.sessions = withdraw_org_standing(&mut t, org, uid, ctx);
            } else {
                t.standing.record(
                    org,
                    Some(uid),
                    None,
                    StandingChangeKind::RoleChanged,
                    ctx.now,
                );
                for w in &c.removed {
                    t.standing.record(
                        org,
                        Some(uid),
                        Some(w),
                        StandingChangeKind::WorkspaceRemoved,
                        ctx.now,
                    );
                    c.sessions
                        .extend(crate::chat_store::memory_cleanup_standing(
                            &mut t,
                            org,
                            Some(w),
                            uid,
                            false,
                            ctx,
                        ));
                }
            }
            t.authorization_audit.append(&mut c.audit);
        }
        if old != next || !changes.is_empty() {
            t.directories.insert(org.into(), next_version(old, next));
        }
        Ok(changes)
    }
}
fn db(e: tokio_postgres::Error) -> StoreError {
    StoreError::Database(e.to_string())
}
#[async_trait]
impl DirectoryStore for PgStore {
    async fn directory(&self, org: &str) -> Result<Directory, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let row = tx
            .query_opt(
                "SELECT resources FROM collab_directories WHERE org_id=$1",
                &[&org],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        row.map(|r| {
            serde_json::from_value(r.get(0)).map_err(|e| StoreError::Corrupt(e.to_string()))
        })
        .transpose()
        .map(Option::unwrap_or_default)
    }
    async fn apply_directory(
        &self,
        org: &str,
        tenant: &str,
        old: &Directory,
        next: &Directory,
        ctx: &AuthorizationContext,
        all: bool,
        preview: bool,
    ) -> Result<Vec<Change>, StoreError> {
        let mut client = self.client().await?;
        // A preview changes nothing, so it reads one snapshot and holds no
        // row: writers go on beside it. Applying confirms the plan again
        // under the locks below.
        let (tx, lock_row, share_row) = if preview {
            (self.scoped_snapshot(&mut client, org).await?, "", "")
        } else {
            (self.scoped(&mut client, org).await?, "FOR UPDATE", "FOR SHARE")
        };
        if !preview {
            tx.execute(
                "INSERT INTO collab_directories(org_id) VALUES ($1) ON CONFLICT DO NOTHING",
                &[&org],
            )
            .await
            .map_err(db)?;
        }
        let revision: i64 = tx
            .query_opt(
                &format!("SELECT revision FROM collab_directories WHERE org_id=$1 {lock_row}"),
                &[&org],
            )
            .await
            .map_err(db)?
            .map_or(0, |r| r.get(0));
        if revision != old.revision {
            return Err(StoreError::Conflict(serde_json::Value::Null));
        }
        let ids = old.impacted(next, all);
        let participants: Vec<_> = ids
            .iter()
            .map(String::as_str)
            .chain([ctx.actor_user_id.as_str()])
            .collect();
        let roles = if preview {
            tx.query(
                "SELECT user_id, role, paused_at FROM org_memberships WHERE org_id=$1 AND user_id=ANY($2)",
                &[&org, &participants],
            )
            .await
            .map_err(db)?
        } else {
            pg_lock_org_memberships(&tx, org, &participants).await?
        };
        if !locked_org_role(&roles, &ctx.actor_user_id)?
            .is_some_and(OrgRole::can_traverse_workspaces)
            || tx
                .query_opt(
                    &format!("SELECT 1 FROM orgs WHERE id=$1 AND logto_organization_id=$2 {share_row}"),
                    &[&org, &tenant],
                )
                .await
                .map_err(db)?
                .is_none()
        {
            return Err(StoreError::Forbidden);
        }
        let mut people: HashMap<String, Person> = HashMap::new();
        for r in roles {
            let p = people.entry(r.get("user_id")).or_default();
            p.role = Some(
                OrgRole::parse(r.get("role")).map_err(|e| StoreError::Corrupt(e.to_string()))?,
            );
            p.paused = r.get::<_, Option<i64>>("paused_at").is_some();
        }
        for r in tx
            .query(
                "SELECT id,display_name FROM users WHERE id=ANY($1)",
                &[&participants],
            )
            .await
            .map_err(db)?
        {
            people.entry(r.get(0)).or_default().name = Some(r.get(1));
        }
        for r in tx.query(&format!("SELECT user_id,workspace_id,role,expires_at FROM workspace_memberships WHERE org_id=$1 AND user_id=ANY($2) ORDER BY workspace_id,user_id {lock_row}"),&[&org,&participants]).await.map_err(db)?{
            let role=WorkspaceRole::parse(r.get(2)).map_err(|e|StoreError::Corrupt(e.to_string()))?;
            people.entry(r.get(0)).or_default().seats.insert(r.get(1),(role,r.get(3)));
        }
        let mut changes = Vec::new();
        for uid in ids {
            let row = people.remove(&uid).unwrap_or_default();
            if let Some(c) = plan(
                org,
                &uid,
                row,
                old.users.get(&uid),
                next.users.get(&uid),
                ctx,
            )? {
                changes.push(c)
            }
        }
        let spaces: BTreeSet<_> = changes
            .iter()
            .flat_map(|c| c.updates.iter().filter_map(|(w, r)| r.map(|_| w)))
            .collect();
        let spaces: Vec<&str> = spaces.into_iter().map(String::as_str).collect();
        let mut states: HashMap<String, WorkspaceState> = HashMap::new();
        for r in tx
            .query(
                &format!("SELECT id,state FROM workspaces WHERE org_id=$1 AND id=ANY($2) ORDER BY id {share_row}"),
                &[&org, &spaces],
            )
            .await
            .map_err(db)?
        {
            states.insert(r.get(0), WorkspaceState::parse(r.get(1))?);
        }
        for ws in spaces {
            if let Some(e) = states.get(ws).ok_or(StoreError::NotFound)?.write_refusal() {
                return Err(e);
            }
        }
        confirm(ctx, next, &changes)?;
        if preview {
            tx.rollback().await.map_err(db)?;
            return Ok(changes);
        }
        for c in &mut changes {
            let uid = &c.user;
            if let Some(u) = next.users.get(uid) {
                tx.execute("INSERT INTO users(id,display_name,created_at,updated_at) VALUES($1,$2,$3,$3) ON CONFLICT DO NOTHING",&[uid,&u.display,&ctx.now]).await.map_err(db)?;
                tx.execute("INSERT INTO org_memberships(org_id,user_id,role,created_at,updated_at,paused_at) VALUES($1,$2,'member',$3,$3,$4)
                 ON CONFLICT(org_id,user_id) DO UPDATE SET updated_at=$3,paused_at=CASE WHEN $4 IS NULL THEN NULL ELSE COALESCE(org_memberships.paused_at,$4) END",
                    &[&org,uid,&ctx.now,&(!u.active).then_some(ctx.now)]).await.map_err(db)?;
                tx.execute("UPDATE users SET display_name=$2,updated_at=$3 WHERE id=$1 AND display_name IS DISTINCT FROM $2",&[uid,&u.display,&ctx.now]).await.map_err(db)?;
                tx.execute("INSERT INTO external_identities(id,user_id,provider,subject,tenant,linked_at) VALUES ($1,$2,'logto',$3,$4,$5)
                    ON CONFLICT(provider,tenant,subject) DO NOTHING",&[&format!("ext_{}",uuid::Uuid::new_v4().simple()),uid,&u.external,&tenant,&ctx.now]).await.map_err(db)?;
                if tx.query_opt("SELECT 1 FROM external_identities WHERE provider='logto' AND tenant=$1 AND subject=$2 AND user_id=$3",&[&tenant,&u.external,uid]).await.map_err(db)?.is_none(){return Err(StoreError::Refused("identity_changed"))}
                for (w, r) in &c.updates {
                    if let Some(role) = r {
                        tx.execute("INSERT INTO workspace_memberships(org_id,workspace_id,user_id,role,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)
                            ON CONFLICT(org_id,workspace_id,user_id) DO UPDATE SET role=$4,updated_at=$5",&[&org,w,uid,&role.as_str(),&ctx.now]).await.map_err(db)?;
                    } else {
                        tx.execute("DELETE FROM workspace_memberships WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3",&[&org,w,uid]).await.map_err(db)?;
                    }
                }
            } else {
                tx.execute(
                    "DELETE FROM workspace_memberships WHERE org_id=$1 AND user_id=$2",
                    &[&org, uid],
                )
                .await
                .map_err(db)?;
                tx.execute(
                    "DELETE FROM org_memberships WHERE org_id=$1 AND user_id=$2",
                    &[&org, uid],
                )
                .await
                .map_err(db)?;
            }
            if c.withdraw {
                c.sessions = pg_withdraw_org_standing(&tx, org, uid, ctx).await?;
            } else {
                crate::standing::pg_record(
                    &tx,
                    org,
                    Some(uid),
                    None,
                    StandingChangeKind::RoleChanged,
                    ctx.now,
                )
                .await?;
                for w in &c.removed {
                    crate::standing::pg_record(
                        &tx,
                        org,
                        Some(uid),
                        Some(w),
                        StandingChangeKind::WorkspaceRemoved,
                        ctx.now,
                    )
                    .await?;
                    c.sessions.extend(
                        crate::chat_store::pg_cleanup_standing(&tx, org, Some(w), uid, false, ctx)
                            .await?,
                    );
                }
            }
            for row in &c.audit {
                insert_authorization_audit(&tx, row).await?;
            }
        }
        if next != old || !changes.is_empty() {
            let saved = next_version(old, next);
            tx.execute(
                "UPDATE collab_directories SET revision=$2, resources=$3 WHERE org_id=$1",
                &[&org, &saved.revision, &serde_json::json!(saved)],
            )
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(changes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context() -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: "operator".into(),
            reason: "Directory reconciliation".into(),
            request_id: "request".into(),
            grant_id: None,
            source: serde_json::json!({}),
            now: 1,
        }
    }

    #[test]
    fn join_reconcile_and_offboard_plan_only_the_required_changes() {
        let user: User = serde_json::from_value(serde_json::json!({
            "external": "external-id", "name": "ada", "display": "Ada",
            "active": true, "seats": { "team": WorkspaceRole::Member }
        }))
        .unwrap();
        let ctx = context();
        let joined = plan("org", "ada", Person::default(), None, Some(&user), &ctx)
            .unwrap()
            .unwrap();
        assert_eq!(joined.operation, "join");
        assert_eq!(joined.updates["team"], Some(WorkspaceRole::Member));
        assert!(!joined.withdraw);

        let member = || Person {
            role: Some(OrgRole::Member),
            name: Some("Ada".into()),
            seats: BTreeMap::from([("team".into(), (WorkspaceRole::Member, None))]),
            ..Person::default()
        };
        assert!(plan("org", "ada", member(), Some(&user), Some(&user), &ctx)
            .unwrap()
            .is_none());
        let mut edited = user.clone();
        edited.seats.clear();
        let change = plan("org", "ada", member(), Some(&user), Some(&edited), &ctx)
            .unwrap()
            .unwrap();
        assert_eq!(change.operation, "update");
        assert_eq!(change.updates["team"], None);
        assert_eq!(change.removed, ["team"]);

        let removed = plan("org", "ada", member(), Some(&user), None, &ctx)
            .unwrap()
            .unwrap();
        assert_eq!(removed.operation, "offboard");
        assert!(removed.withdraw);
        assert_eq!(removed.workspaces, ["team"]);
        assert!(plan("org", "ada", Person::default(), None, None, &ctx)
            .unwrap()
            .is_none());
    }
}
