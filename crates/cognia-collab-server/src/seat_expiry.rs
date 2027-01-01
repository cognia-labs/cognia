//! A workspace seat may carry an end (`expires_at`). This sweeper removes
//! seats whose end has passed, through the same store path a removal takes:
//! a standing change (ADR-0253), the holder's shared-conversation standing
//! recomputed, a `workspace.member.expired` audit row, their tickets revoked
//! and membership frames published. Live admission reads (`membership` /
//! `list_workspace_memberships`) already refuse a seat once `expires_at <= now`;
//! this sweeper deletes the row, writes the expiry audit, revokes live tickets
//! and broadcasts membership frames, re-checking under the store's lock so a
//! renewed seat is kept.

use std::time::Duration;

use crate::api::AppState;
use crate::feed::{self, FeedFrame};
use crate::store::{LapsedSeat, StoreError};
use crate::sweep_retries::SweepRetries;

pub const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const SWEEP_BATCH: usize = 200;

/// One pass: every seat lapsed at the pass's `now`, page by page. Returns how
/// many were removed. One that fails is logged, left behind and tried again
/// in a later pass, as `retries` says.
pub async fn sweep_lapsed_seats(state: &AppState, retries: &mut SweepRetries<LapsedSeat>) -> Result<usize, StoreError> {
    let now = (state.now)();
    let mut removed = 0;
    let mut after = None;
    retries.begin_pass();
    loop {
        let mut lapsed = state.store.lapsed_seats(now, after.as_ref(), SWEEP_BATCH).await?;
        let full = lapsed.len() == SWEEP_BATCH;
        after = lapsed.last().cloned();
        lapsed.retain(|seat| !retries.must_wait(seat));
        for seat in lapsed {
            match state.store.expire_workspace_seat(&seat, now).await {
                Ok(Some(affected)) => {
                    removed += 1;
                    state.canvas_hub.revoke_user_tickets(&seat.org_id, Some(&seat.workspace_id), &seat.user_id);
                    for session_id in affected {
                        state.chat_hub.revoke_user_tickets(&session_id, &seat.user_id);
                    }
                    feed::publish(state, &seat.org_id, FeedFrame::membership(&seat.user_id, None));
                    feed::publish(state, &seat.org_id, FeedFrame::membership(&seat.user_id, Some(&seat.workspace_id)));
                }
                Ok(None) => {}
                Err(error) => {
                    let retry_in = retries.failed(seat.clone());
                    tracing::warn!(%error, org = %seat.org_id, workspace = %seat.workspace_id, ?retry_in, "seat expiry failed");
                }
            }
        }
        if !full {
            retries.end_pass();
            return Ok(removed);
        }
    }
}

/// Run the sweeper for as long as the server runs.
pub fn spawn_seat_expiry_sweeper(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut retries = SweepRetries::new(SWEEP_INTERVAL);
        loop {
            tick.tick().await;
            match sweep_lapsed_seats(&state, &mut retries).await {
                Ok(0) => {}
                Ok(removed) => tracing::info!(removed, "expired workspace seats removed"),
                Err(error) => tracing::warn!(%error, "seat expiry pass failed; retrying next interval"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use cognia_tenant_auth::{OrgRole, WorkspaceRole};

    use super::*;
    use crate::store::{InMemoryStore, Store};

    const ORG: &str = "org_acme00000000000000000";

    fn state(store: InMemoryStore, now: i64) -> AppState {
        let mut state = AppState::new(
            Arc::new(store),
            cognia_tenant_auth::grant::GrantSigner::new(&[5; 32]).unwrap(),
            Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
        );
        state.now = Arc::new(move || now);
        state
    }

    async fn sweep(store: &InMemoryStore, now: i64) -> usize {
        sweep_lapsed_seats(&state(store.clone(), now), &mut SweepRetries::new(SWEEP_INTERVAL)).await.unwrap()
    }

    #[tokio::test]
    async fn a_lapsed_seat_is_removed_audited_and_announced_and_a_live_one_stays() {
        let store = InMemoryStore::new();
        for user in ["usr_guest", "usr_stay", "usr_later"] {
            store.add_user(user, user);
        }
        store.add_org_member(ORG, "usr_stay", OrgRole::Member);
        store.add_workspace(ORG, "proj-1", "Mercury");
        store.add_workspace_member_until(ORG, "proj-1", "usr_guest", WorkspaceRole::Member, 1_000);
        store.add_workspace_member(ORG, "proj-1", "usr_stay", WorkspaceRole::Member);
        store.add_workspace_member_until(ORG, "proj-1", "usr_later", WorkspaceRole::Viewer, 5_000);

        store.set_now(2_000);
        // Admission reads refuse the expired seat immediately, before the sweeper runs.
        assert_eq!(store.membership(ORG, "usr_guest", Some("proj-1")).await.unwrap().workspace_role, None);
        assert!(store.list_workspace_memberships(ORG, "usr_guest").await.unwrap().is_empty());
        assert_eq!(store.membership(ORG, "usr_later", Some("proj-1")).await.unwrap().workspace_role, Some(WorkspaceRole::Viewer));
        let removed = sweep(&store, 2_000).await;
        assert_eq!(removed, 1);
        assert_eq!(store.membership(ORG, "usr_guest", Some("proj-1")).await.unwrap().workspace_role, None);
        assert_eq!(store.membership(ORG, "usr_stay", Some("proj-1")).await.unwrap().workspace_role, Some(WorkspaceRole::Member));
        assert_eq!(store.membership(ORG, "usr_later", Some("proj-1")).await.unwrap().workspace_role, Some(WorkspaceRole::Viewer));
        let audit = store.list_authorization_audit(ORG, 10).await.unwrap();
        let expired = audit.iter().find(|event| event.action == "workspace.member.expired").expect("audited");
        assert_eq!(expired.actor_user_id, "system");
        assert_eq!(expired.target_user_id.as_deref(), Some("usr_guest"));
        assert_eq!(expired.old_role.as_deref(), Some("member"));
        assert_eq!(expired.source["previousExpiresAt"], 1_000);
        // ADR-0253: the standing change a Host follows to cut the person off.
        let changes = store.standing_changes_after(0, 100).await.unwrap().rows;
        assert!(changes.iter().any(|change| change.org_id == ORG
            && change.user_id.as_deref() == Some("usr_guest")
            && change.workspace_id.as_deref() == Some("proj-1")
            && change.kind == crate::standing::StandingChangeKind::WorkspaceRemoved));

        // A second pass finds nothing; the later seat goes once its end comes.
        assert_eq!(sweep(&store, 2_000).await, 0);
        assert_eq!(sweep(&store, 5_000).await, 1);
    }

    #[tokio::test]
    async fn the_finder_pages_every_lapsed_seat_once_earliest_first() {
        let store = InMemoryStore::new();
        store.add_workspace(ORG, "proj-1", "Mercury");
        for (user, ends) in [("usr_b", 2_000), ("usr_a", 2_000), ("usr_first", 1_000), ("usr_later", 9_000)] {
            store.add_user(user, user);
            store.add_workspace_member_until(ORG, "proj-1", user, WorkspaceRole::Member, ends);
        }
        let mut found = Vec::new();
        while let Some(next) = store.lapsed_seats(2_000, found.last(), 1).await.unwrap().pop() {
            found.push(next);
        }
        let users: Vec<_> = found.iter().map(|seat| seat.user_id.as_str()).collect();
        assert_eq!(users, ["usr_first", "usr_a", "usr_b"]);
    }

    #[tokio::test]
    async fn a_seat_renewed_before_its_removal_is_kept() {
        let store = InMemoryStore::new();
        store.add_user("usr_guest", "Guest");
        store.add_workspace(ORG, "proj-1", "Mercury");
        store.set_now(2_000);
        store.add_workspace_member_until(ORG, "proj-1", "usr_guest", WorkspaceRole::Member, 1_000);
        assert_eq!(store.membership(ORG, "usr_guest", Some("proj-1")).await.unwrap().workspace_role, None);
        let lapsed = store.lapsed_seats(2_000, None, 10).await.unwrap();
        assert_eq!(lapsed.len(), 1);
        // Renewed between the finder and the removal.
        store.add_workspace_member_until(ORG, "proj-1", "usr_guest", WorkspaceRole::Member, 9_000);
        assert_eq!(store.expire_workspace_seat(&lapsed[0], 2_000).await.unwrap(), None);
        assert_eq!(store.membership(ORG, "usr_guest", Some("proj-1")).await.unwrap().workspace_role, Some(WorkspaceRole::Member));
    }

    #[tokio::test]
    async fn expired_seats_are_immediately_refused_across_direct_membership_auth_paths() {
        let store = InMemoryStore::new();
        store.add_user("usr_guest", "Guest");
        store.add_user("usr_maint_live", "Live Maintainer");
        store.add_user("usr_maint_exp", "Expired Maintainer");
        store.add_org_member(ORG, "usr_maint_live", OrgRole::Member);
        store.add_org_member(ORG, "usr_maint_exp", OrgRole::Member);
        store.add_workspace(ORG, "proj-1", "Mercury");
        store.link_external_identity(ORG, "logto", None, "sub-guest", "usr_guest");
        store.add_workspace_member_until(ORG, "proj-1", "usr_guest", WorkspaceRole::Maintainer, 1_000);
        store.add_workspace_member(ORG, "proj-1", "usr_maint_live", WorkspaceRole::Maintainer);
        store.add_workspace_member_until(ORG, "proj-1", "usr_maint_exp", WorkspaceRole::Maintainer, 1_000);

        store.set_now(2_000);
        // Direct membership & account discovery queries immediately ignore lapsed seats.
        assert!(!store.human_is_workspace_member(ORG, "proj-1", "usr_guest").await.unwrap());
        let subject = crate::store::SubjectRef {
            provider: "logto".into(),
            tenant: None,
            subject: "sub-guest".into(),
        };
        assert!(store.list_account_memberships(&subject).await.unwrap().is_empty());

        // An expired maintainer does NOT count as a remaining managing maintainer on leave_workspace.
        let leave_err = store
            .leave_workspace(
                ORG,
                "proj-1",
                "usr_maint_live",
                None,
                crate::store::AuthorizationContext {
                    actor_user_id: "usr_maint_live".into(),
                    reason: "leave".into(),
                    request_id: "req-leave-1".into(),
                    grant_id: None,
                    source: serde_json::json!({}),
                    now: 2_000,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(leave_err, crate::store::StoreError::Refused(_)));

        // An expired Maintainer cannot leave with a successor to promote another user,
        // nor mutate or extend another member's workspace seat.
        store.add_user("usr_ally", "Ally");
        store.add_org_member(ORG, "usr_ally", OrgRole::Member);
        store.add_workspace_member(ORG, "proj-1", "usr_ally", WorkspaceRole::Viewer);
        let expired_leave_ctx = crate::store::AuthorizationContext {
            actor_user_id: "usr_maint_exp".into(),
            reason: "handover".into(),
            request_id: "req-exp-leave".into(),
            grant_id: None,
            source: serde_json::json!({}),
            now: 2_000,
        };
        assert!(matches!(
            store
                .leave_workspace(ORG, "proj-1", "usr_maint_exp", Some("usr_ally"), expired_leave_ctx.clone())
                .await,
            Err(crate::store::StoreError::NotFound)
        ));
        // Ally stays a Viewer — never promoted to Maintainer.
        assert_eq!(
            store.membership(ORG, "usr_ally", Some("proj-1")).await.unwrap().workspace_role,
            Some(WorkspaceRole::Viewer)
        );
        // Expired Maintainer cannot promote or remove another member or set seat expiry.
        assert!(matches!(
            store
                .set_workspace_member(ORG, "proj-1", "usr_ally", WorkspaceRole::Member, expired_leave_ctx.clone())
                .await,
            Err(crate::store::StoreError::Forbidden)
        ));
        assert!(matches!(
            store
                .remove_workspace_member(ORG, "proj-1", "usr_ally", expired_leave_ctx.clone())
                .await,
            Err(crate::store::StoreError::Forbidden)
        ));
        assert!(matches!(
            store
                .set_workspace_seat_expiry(ORG, "proj-1", "usr_ally", Some(9_000), expired_leave_ctx)
                .await,
            Err(crate::store::StoreError::Forbidden)
        ));
    }
}
