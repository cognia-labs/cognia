//! Personal windows for the holder and each eligible renewer. A reminder
//! belongs to a particular end date. Renewal changes its identity.
use futures_util::StreamExt;
use crate::{
    api::{authorization, AppState, Failure},
    auth::{authorize_workspace_role_mutation, readable_scope, verify_grant},
    notifications::{NewNotification, NotificationKind, NotificationSubject},
    store::{InMemoryStore, PgStore, StoreError, WorkspaceState},
};
use async_trait::async_trait;
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, time::Duration};
use uuid::Uuid;

const DAY: i64 = 86_400_000;
#[derive(Debug, Clone)]
pub struct Reminder {
    workspace: String,
    holder: String,
    end: i64,
    recipient: String,
    /// Read with the seat, never stored: it can change before the end does.
    pub(crate) workspace_state: WorkspaceState,
}
impl Reminder {
    pub fn key(&self) -> String {
        format!("seat:{}:{}:{}", self.workspace, self.holder, self.end)
    }
}
#[async_trait]
pub trait ReminderStore: Send + Sync {
    async fn reminder_days(
        &self,
        org: &str,
        user: &str,
        write: Option<i32>,
    ) -> Result<i32, StoreError>;
    async fn upcoming_orgs(&self, now: i64) -> Result<Vec<String>, StoreError>;
    /// With a reader, return their still-current reminders, including those
    /// already delivered. The background job asks for outstanding ones only.
    async fn seat_reminders(
        &self,
        org: &str,
        reader: Option<&str>,
        now: i64,
    ) -> Result<Vec<Reminder>, StoreError>;
    async fn acknowledge_reminder(&self, org: &str, row: &Reminder) -> Result<(), StoreError>;
}

#[async_trait]
impl ReminderStore for InMemoryStore {
    async fn reminder_days(
        &self,
        org: &str,
        user: &str,
        write: Option<i32>,
    ) -> Result<i32, StoreError> {
        let mut t = self.tables.write();
        let key = (org.into(), user.into());
        if let Some(days) = write {
            t.reminder_days.insert(key.clone(), days);
        }
        Ok(*t.reminder_days.get(&key).unwrap_or(&7))
    }
    async fn upcoming_orgs(&self, now: i64) -> Result<Vec<String>, StoreError> {
        let t = self.tables.read();
        Ok(t.seat_expiry
            .iter()
            .filter(|(_, end)| **end > now && **end <= now + 30 * DAY)
            .map(|((o, _, _), _)| o.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect())
    }
    async fn seat_reminders(
        &self,
        org: &str,
        reader: Option<&str>,
        now: i64,
    ) -> Result<Vec<Reminder>, StoreError> {
        let mut t = self.tables.write();
        t.reminder_acks.retain(|_, end| *end > now);
        let mut out = vec![];
        for ((o, w, h), &end) in &t.seat_expiry {
            if o != org || end <= now || end > now + 30 * DAY {
                continue;
            }
            let Some(role) = t.active_workspace_role(o, w, h, now) else {
                continue;
            };
            let managers = t
                .org_memberships
                .keys()
                .filter(|(tenant, u)| {
                    tenant == org
                        && u != h
                        && authorize_workspace_role_mutation(
                            t.active_org_role(org, u),
                            t.active_workspace_role(org, w, u, now),
                            Some(role),
                            None,
                        )
                        .is_ok()
                })
                .map(|(_, u)| u);
            for user in std::iter::once(h).chain(managers) {
                if reader.is_some_and(|id| id != user) {
                    continue;
                }
                let days = *t
                    .reminder_days
                    .get(&(o.clone(), user.clone()))
                    .unwrap_or(&7);
                if end > now + i64::from(days) * DAY {
                    continue;
                }
                let row = Reminder {
                    workspace: w.clone(),
                    holder: h.clone(),
                    end,
                    recipient: user.clone(),
                    workspace_state: t
                        .workspaces
                        .get(&(o.clone(), w.clone()))
                        .map_or(WorkspaceState::Active, |workspace| workspace.state),
                };
                if reader.is_some()
                    || !t
                        .reminder_acks
                        .contains_key(&(o.clone(), user.clone(), row.key()))
                {
                    out.push(row);
                }
            }
        }
        Ok(out)
    }
    async fn acknowledge_reminder(&self, org: &str, row: &Reminder) -> Result<(), StoreError> {
        self.tables
            .write()
            .reminder_acks
            .insert((org.into(), row.recipient.clone(), row.key()), row.end);
        Ok(())
    }
}
fn db(e: tokio_postgres::Error) -> StoreError {
    StoreError::Database(e.to_string())
}
#[async_trait]
impl ReminderStore for PgStore {
    async fn reminder_days(
        &self,
        org: &str,
        user: &str,
        write: Option<i32>,
    ) -> Result<i32, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let value = if let Some(days) = write {
            tx.execute(
                "INSERT INTO seat_reminder_preferences(org_id,user_id,days) VALUES ($1,$2,$3)
                ON CONFLICT(org_id,user_id) DO UPDATE SET days=EXCLUDED.days",
                &[&org, &user, &days],
            )
            .await
            .map_err(db)?;
            days
        } else {
            tx.query_opt(
                "SELECT days FROM seat_reminder_preferences WHERE org_id=$1 AND user_id=$2",
                &[&org, &user],
            )
            .await
            .map_err(db)?
            .map_or(7, |r| r.get(0))
        };
        tx.commit().await.map_err(db)?;
        Ok(value)
    }
    async fn upcoming_orgs(&self, now: i64) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self
            .settings_scoped(&mut client, &[("app.seat_expiry_sweep", "find")])
            .await?;
        let rows=tx.query("SELECT DISTINCT org_id FROM workspace_memberships WHERE expires_at>$1 AND expires_at<=$2",&[&now,&(now+30*DAY)]).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(rows.iter().map(|r| r.get(0)).collect())
    }
    async fn seat_reminders(
        &self,
        org: &str,
        reader: Option<&str>,
        now: i64,
    ) -> Result<Vec<Reminder>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        if reader.is_none() {
            tx.execute(
                "DELETE FROM seat_reminder_acks WHERE org_id=$1 AND expires_at<=$2",
                &[&org, &now],
            )
            .await
            .map_err(db)?;
        }
        // A guest maintainer cannot renew others, and only org managers
        // renew a maintainer. UNION collapses a holder who is also a manager.
        let rows=tx.query("WITH due AS (
             SELECT workspace_id,user_id,expires_at,role FROM unpaused_workspace_memberships
             WHERE org_id=$1 AND expires_at>$2 AND expires_at<=$3
           ), recipients AS (
             SELECT workspace_id,user_id,expires_at,user_id AS recipient FROM due
             UNION SELECT d.workspace_id,d.user_id,d.expires_at,m.user_id FROM due d JOIN org_memberships m
               ON m.org_id=$1 AND m.paused_at IS NULL AND m.role IN ('owner','admin')
             UNION SELECT d.workspace_id,d.user_id,d.expires_at,w.user_id FROM due d
               JOIN workspace_memberships w ON w.org_id=$1 AND w.workspace_id=d.workspace_id AND w.role='maintainer'
               JOIN org_memberships m ON m.org_id=w.org_id AND m.user_id=w.user_id AND m.paused_at IS NULL
               WHERE d.role<>'maintainer' AND (w.expires_at IS NULL OR w.expires_at>$2)
           )
           SELECT r.workspace_id,r.user_id,r.expires_at,r.recipient,ws.state FROM recipients r
           JOIN workspaces ws ON ws.org_id=$1 AND ws.id=r.workspace_id
           LEFT JOIN seat_reminder_preferences p ON p.org_id=$1 AND p.user_id=r.recipient
           WHERE r.expires_at<=$2+COALESCE(p.days,7)::bigint*86400000
             AND (($4::text IS NOT NULL AND r.recipient=$4) OR ($4 IS NULL AND NOT EXISTS (
               SELECT FROM seat_reminder_acks a WHERE a.org_id=$1 AND a.user_id=r.recipient
                 AND a.dedupe_key='seat:'||r.workspace_id||':'||r.user_id||':'||r.expires_at)))",
            &[&org,&now,&(now+30*DAY),&reader]).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter()
            .map(|r| {
                Ok(Reminder {
                    workspace: r.get(0),
                    holder: r.get(1),
                    end: r.get(2),
                    recipient: r.get(3),
                    workspace_state: WorkspaceState::parse(r.get(4))?,
                })
            })
            .collect()
    }
    async fn acknowledge_reminder(&self, org: &str, row: &Reminder) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        tx.execute("INSERT INTO seat_reminder_acks(org_id,user_id,dedupe_key,expires_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",&[&org,&row.recipient,&row.key(),&row.end]).await.map_err(db)?;
        tx.commit().await.map_err(db)
    }
}

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/v1/orgs/{org}/notifications/seat-reminders",
        get(read).put(save),
    )
}
#[derive(Serialize, Deserialize)]
struct Window {
    days: i32,
}
async fn preference(
    state: AppState,
    org: String,
    headers: HeaderMap,
    days: Option<i32>,
) -> Result<Json<Window>, Failure> {
    let claims = verify_grant(&state.signer, authorization(&headers), &org).await?;
    readable_scope(state.store.as_ref(), &claims).await?;
    if !crate::auth::grant_covers(&claims, None) {
        return Err(StoreError::Forbidden.into());
    }
    if days.is_some_and(|n| !matches!(n, 1 | 7 | 14 | 30)) {
        return Err(Failure::BadRequest("unsupported reminder window".into()));
    }
    Ok(Json(Window {
        days: state
            .store
            .reminder_days(&org, claims.user_id.as_str(), days)
            .await?,
    }))
}
async fn read(
    State(s): State<AppState>,
    Path(o): Path<String>,
    h: HeaderMap,
) -> Result<Json<Window>, Failure> {
    preference(s, o, h, None).await
}
async fn save(
    State(s): State<AppState>,
    Path(o): Path<String>,
    h: HeaderMap,
    Json(window): Json<Window>,
) -> Result<Json<Window>, Failure> {
    preference(s, o, h, Some(window.days)).await
}

/// Optional deployment route when all of a person's hosts are asleep.
/// The gateway owns subscription choices and deduplicates by notification id.
#[derive(Clone)]
pub struct Relay {
    client: reqwest::Client,
    url: reqwest::Url,
}
impl Relay {
    pub fn new(url: &str) -> anyhow::Result<Self> {
        let url = reqwest::Url::parse(url)?;
        anyhow::ensure!(
            url.scheme() == "https",
            "COLLAB_SEAT_PUSH_URL requires HTTPS"
        );
        Ok(Self {
            url,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()?,
        })
    }
}
async fn send(state: &AppState, org: &str, r: &Reminder) -> Result<(), StoreError> {
    let (row, created) = state
        .notification_store
        .record(NewNotification {
            id: format!("ntf_{}", Uuid::new_v4().simple()),
            org_id: org.into(),
            recipient_user_id: r.recipient.clone(),
            workspace_id: Some(r.workspace.clone()),
            kind: NotificationKind::SeatExpiring,
            subject: NotificationSubject {
                entity: "workspace_seat".into(),
                id: r.holder.clone(),
            },
            actor_user_id: None,
            dedupe_key: r.key(),
            created_at: (state.now)(),
        })
        .await?;
    if created {
        crate::feed::publish(
            state,
            org,
            crate::feed::FeedFrame::Notification {
                recipient_user_id: r.recipient.clone(),
                seq: row.seq,
            },
        );
    }
    if let Some(relay) = &state.reminder_relay {
        if row.read_at.is_none() {
            let result=relay.client.post(relay.url.clone()).header("Idempotency-Key",&row.id)
                .json(&serde_json::json!({"orgId":org,"recipientUserId":r.recipient,"notificationId":row.id,
                  "kind":row.kind,"expiresAt":r.end})).send().await;
            if !result.is_ok_and(|response| response.status().is_success()) {
                tracing::warn!("seat reminder gateway did not acknowledge delivery");
                return Ok(());
            }
        }
    }
    state.store.acknowledge_reminder(org, r).await
}
/// How many organizations one sweep serves at a time, so one whose gateway
/// answers slowly holds back a place in the line and not the line.
pub(crate) const SWEPT_ORGS: usize = 4;

pub(crate) async fn sweep(state: &AppState) -> Result<(), StoreError> {
    let now = (state.now)();
    futures_util::stream::iter(state.store.upcoming_orgs(now).await?)
        .for_each_concurrent(SWEPT_ORGS, |org| async move {
            if let Err(error) = remind_org(state, &org, now).await {
                tracing::warn!(%error,"reminder lookup failed");
            }
        })
        .await;
    Ok(())
}
async fn remind_org(state: &AppState, org: &str, now: i64) -> Result<(), StoreError> {
    if state.store.org_suspended(org).await? {
        return Ok(());
    }
    futures_util::stream::iter(state.store.seat_reminders(org, None, now).await?)
        .for_each_concurrent(8, |row| async move {
            if let Err(error) = send(state, org, &row).await {
                tracing::warn!(%error,"reminder pending");
            }
        })
        .await;
    Ok(())
}
/// Seat reminders and access review notices, each on its own clock: neither
/// waits for the other's organizations.
pub fn spawn(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::join!(
            every_five_minutes(|| async {
                if let Err(error) = sweep(&state).await {
                    tracing::warn!(%error,"seat reminder sweep failed");
                }
            }),
            every_five_minutes(|| async {
                if let Err(error) = crate::review_api::sweep(&state).await {
                    tracing::warn!(%error,"access review sweep failed");
                }
            }),
        );
    })
}
async fn every_five_minutes<F: std::future::Future<Output = ()>>(work: impl Fn() -> F) {
    let mut tick = tokio::time::interval(Duration::from_secs(300));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        work().await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    use std::sync::Arc;
    #[tokio::test]
    async fn personal_windows_both_sides_and_stale_or_replayed_rows() {
        let store = InMemoryStore::new();
        let org = "org_acme00000000000000000";
        for user in ["usr_holder", "usr_owner", "usr_mgr", "usr_other"] {
            store.add_user(user, user);
        }
        store.add_org_member(org, "usr_owner", OrgRole::Owner);
        store.add_org_member(org, "usr_mgr", OrgRole::Member);
        for w in ["a", "b"] {
            store.add_workspace(org, w, w);
            store.add_workspace_member_until(org, w, "usr_holder", WorkspaceRole::Viewer, 10 * DAY);
        }
        store.add_workspace_member(org, "a", "usr_mgr", WorkspaceRole::Maintainer);
        store.add_workspace_member(org, "a", "usr_other", WorkspaceRole::Maintainer);
        store.set_now(DAY);
        let mut state = AppState::new(
            Arc::new(store.clone()),
            cognia_tenant_auth::grant::GrantSigner::new(&[2; 32]).unwrap(),
            Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
        );
        state.now = Arc::new(|| DAY);
        store
            .reminder_days(org, "usr_owner", Some(14))
            .await
            .unwrap();
        sweep(&state).await.unwrap();
        assert_eq!(
            state
                .notification_store
                .latest_seq(org, "usr_owner")
                .await
                .unwrap(),
            2
        );
        assert_eq!(
            state
                .notification_store
                .latest_seq(org, "usr_holder")
                .await
                .unwrap(),
            0
        );
        state.now = Arc::new(|| 4 * DAY);
        sweep(&state).await.unwrap();
        sweep(&state).await.unwrap();
        for (user, count) in [
            ("usr_owner", 2),
            ("usr_mgr", 1),
            ("usr_holder", 2),
            ("usr_other", 0),
        ] {
            assert_eq!(
                state
                    .notification_store
                    .latest_seq(org, user)
                    .await
                    .unwrap(),
                count
            );
        }
        store.add_workspace_member_until(org, "a", "usr_holder", WorkspaceRole::Viewer, 40 * DAY);
        store.add_workspace_member(org, "b", "usr_holder", WorkspaceRole::Member);
        assert!(store
            .seat_reminders(org, Some("usr_holder"), 4 * DAY)
            .await
            .unwrap()
            .is_empty());
        assert!(store
            .seat_reminders(org, Some("usr_owner"), 4 * DAY)
            .await
            .unwrap()
            .is_empty());
        store.add_workspace_member_until(org, "a", "usr_holder", WorkspaceRole::Viewer, 8 * DAY);
        sweep(&state).await.unwrap();
        assert_eq!(
            state
                .notification_store
                .latest_seq(org, "usr_mgr")
                .await
                .unwrap(),
            2
        );
    }
}
