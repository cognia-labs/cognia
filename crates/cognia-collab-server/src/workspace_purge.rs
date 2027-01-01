//! F01: a retired shared workspace stays readable for
//! [`crate::store::RETIRE_GRACE_MS`], then this sweeper purges it through
//! the store: its shared conversations, canvases, team files, issues, plans,
//! runs, invitations and seats go (object bytes are queued for reclaim by
//! migration 0021's triggers), every seat holder gets a standing change
//! (ADR-0253), a `workspace.purged` audit row is written by `system`, the
//! holders' canvas tickets are revoked and membership and workspace frames
//! are published. A restore that wins the race keeps the workspace, because
//! each purge re-checks the state and the deadline under the row lock.

use std::time::Duration;

use crate::api::AppState;
use crate::feed::{self, FeedEntity, FeedFrame};
use crate::store::{PurgeableWorkspace, StoreError};
use crate::sweep_retries::SweepRetries;

pub const SWEEP_INTERVAL: Duration = Duration::from_secs(300);
const SWEEP_BATCH: usize = 20;

/// One pass: every retired workspace whose grace has passed at the pass's
/// `now`, page by page. Returns how many were purged. One that fails is
/// logged, left behind and tried again in a later pass, as `retries` says.
pub async fn sweep_retired_workspaces(
    state: &AppState,
    retries: &mut SweepRetries<PurgeableWorkspace>,
) -> Result<usize, StoreError> {
    let now = (state.now)();
    let mut purged = 0;
    let mut after = None;
    retries.begin_pass();
    loop {
        let mut due = state.store.purgeable_workspaces(now, after.as_ref(), SWEEP_BATCH).await?;
        let full = due.len() == SWEEP_BATCH;
        after = due.last().cloned();
        due.retain(|workspace| !retries.must_wait(workspace));
        for workspace in due {
            let PurgeableWorkspace { org_id, workspace_id, .. } = &workspace;
            match state.store.purge_workspace(org_id, workspace_id, now).await {
                Ok(Some(seats)) => {
                    purged += 1;
                    for user_id in &seats {
                        state.canvas_hub.revoke_user_tickets(org_id, Some(workspace_id), user_id).await;
                        feed::publish(state, org_id, FeedFrame::membership(user_id, None));
                        feed::publish(state, org_id, FeedFrame::membership(user_id, Some(workspace_id)));
                    }
                    feed::publish(
                        state,
                        org_id,
                        FeedFrame::invalidate(FeedEntity::Workspace, workspace_id, workspace_id, now),
                    );
                }
                Ok(None) => {}
                Err(error) => {
                    let retry_in = retries.failed(workspace.clone());
                    tracing::warn!(%error, org = %org_id, workspace = %workspace_id, ?retry_in, "workspace purge failed");
                }
            }
        }
        if !full {
            retries.end_pass();
            return Ok(purged);
        }
    }
}

/// Run the sweeper for as long as the server runs.
pub fn spawn_workspace_purge_sweeper(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut retries = SweepRetries::new(SWEEP_INTERVAL);
        loop {
            tick.tick().await;
            match sweep_retired_workspaces(&state, &mut retries).await {
                Ok(0) => {}
                Ok(purged) => tracing::info!(purged, "retired workspaces purged"),
                Err(error) => tracing::warn!(%error, "workspace purge pass failed; retrying next interval"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use cognia_tenant_auth::{OrgRole, WorkspaceRole};

    use super::*;
    use crate::model::{IssuePriority, IssueStatus};
    use crate::store::{
        AuthorizationContext, InMemoryStore, IssueQuery, NewIssue, Store, WorkspaceChange, WorkspaceState,
        RETIRE_GRACE_MS,
    };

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
        sweep_retired_workspaces(&state(store.clone(), now), &mut SweepRetries::new(SWEEP_INTERVAL)).await.unwrap()
    }

    fn admin(now: i64) -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: "usr_admin".into(),
            reason: "end of project".into(),
            request_id: format!("req-{now}"),
            grant_id: None,
            source: serde_json::json!({}),
            now,
        }
    }

    fn issue(workspace_id: &str, id: &str) -> NewIssue {
        NewIssue {
            id: id.into(),
            org_id: ORG.into(),
            workspace_id: workspace_id.into(),
            issue_project_id: "default".into(),
            title: "Ship it".into(),
            body: None,
            status: IssueStatus::Todo,
            priority: IssuePriority::None,
            board_order: 0.0,
            assignee: None,
            created_by: crate::model::CollabActor { kind: crate::model::ActorKind::Human, id: "usr_member".into(), label: None },
            now: 1,
            operation_id: format!("op-{id}"),
        }
    }

    fn seeded() -> InMemoryStore {
        let store = InMemoryStore::new();
        for user in ["usr_admin", "usr_member"] {
            store.add_user(user, user);
        }
        store.add_org_member(ORG, "usr_admin", OrgRole::Admin);
        store.add_workspace(ORG, "proj-gone", "Mercury");
        store.add_workspace(ORG, "proj-kept", "Venus");
        store.add_workspace_member(ORG, "proj-gone", "usr_member", WorkspaceRole::Member);
        store.add_workspace_member(ORG, "proj-kept", "usr_member", WorkspaceRole::Member);
        store
    }

    #[tokio::test]
    async fn a_retired_workspace_is_purged_once_its_grace_passes_and_only_then() {
        let store = seeded();
        store.create_issue(issue("proj-gone", "iss-gone")).await.unwrap();
        store.create_issue(issue("proj-kept", "iss-kept")).await.unwrap();
        let retired = store
            .change_workspace(ORG, "proj-gone", WorkspaceChange { expected_updated_at: 0, name: None, state: Some(WorkspaceState::Retired) }, admin(1_000))
            .await
            .unwrap();
        assert_eq!(retired.purge_after, Some(1_000 + RETIRE_GRACE_MS));

        // Inside the grace nothing goes.
        assert_eq!(sweep(&store, 2_000).await, 0);
        assert_eq!(store.workspace_state(ORG, "proj-gone").await.unwrap(), Some(WorkspaceState::Retired));

        let due = 1_000 + RETIRE_GRACE_MS;
        assert_eq!(sweep(&store, due).await, 1);
        assert_eq!(store.workspace_state(ORG, "proj-gone").await.unwrap(), None);
        assert_eq!(store.membership(ORG, "usr_member", Some("proj-gone")).await.unwrap().workspace_role, None);
        assert!(store.get_issue(ORG, "iss-gone").await.unwrap().is_none());
        // The other workspace keeps its content and seats.
        assert!(store.get_issue(ORG, "iss-kept").await.unwrap().is_some());
        assert_eq!(
            store.membership(ORG, "usr_member", Some("proj-kept")).await.unwrap().workspace_role,
            Some(WorkspaceRole::Member)
        );
        let listed = store.list_issues(ORG, IssueQuery::default()).await.unwrap();
        assert_eq!(listed.iter().map(|issue| issue.id.as_str()).collect::<Vec<_>>(), ["iss-kept"]);

        let audit = store.list_authorization_audit(ORG, 20).await.unwrap();
        let purged = audit.iter().find(|event| event.action == "workspace.purged").expect("audited");
        assert_eq!(purged.actor_user_id, "system");
        assert_eq!(purged.workspace_id.as_deref(), Some("proj-gone"));
        assert_eq!(purged.source["resourceType"], "workspace");
        let changes = store.standing_changes_after(0, 100).await.unwrap().rows;
        assert!(changes.iter().any(|change| change.user_id.as_deref() == Some("usr_member")
            && change.workspace_id.as_deref() == Some("proj-gone")
            && change.kind == crate::standing::StandingChangeKind::WorkspaceRemoved));

        // A second pass finds nothing.
        assert_eq!(sweep(&store, due).await, 0);
    }

    #[tokio::test]
    async fn the_finder_pages_every_due_workspace_once_earliest_first() {
        let store = seeded();
        store.add_workspace(ORG, "proj-also", "Mars");
        for (workspace, at) in [("proj-kept", 1_000), ("proj-gone", 2_000), ("proj-also", 2_000)] {
            store
                .change_workspace(ORG, workspace, WorkspaceChange { expected_updated_at: 0, name: None, state: Some(WorkspaceState::Retired) }, admin(at))
                .await
                .unwrap();
        }
        let mut found = Vec::new();
        while let Some(next) = store
            .purgeable_workspaces(2_000 + RETIRE_GRACE_MS, found.last(), 1)
            .await
            .unwrap()
            .pop()
        {
            found.push(next);
        }
        let ids: Vec<_> = found.iter().map(|workspace| workspace.workspace_id.as_str()).collect();
        assert_eq!(ids, ["proj-kept", "proj-also", "proj-gone"]);
    }

    /// A page full of workspaces that keep failing holds up none behind it, and
    /// each of them is tried again when its wait is over.
    #[tokio::test]
    async fn workspaces_waiting_after_a_failure_hold_up_none_behind_them() {
        let store = seeded();
        let stuck: Vec<String> = (0..SWEEP_BATCH).map(|n| format!("proj-{n:02}")).collect();
        for workspace in &stuck {
            store.add_workspace(ORG, workspace, "Stuck");
        }
        for (workspace, at) in stuck.iter().map(|id| (id.as_str(), 1_000)).chain([("proj-gone", 2_000)]) {
            let change = WorkspaceChange { expected_updated_at: 0, name: None, state: Some(WorkspaceState::Retired) };
            store.change_workspace(ORG, workspace, change, admin(at)).await.unwrap();
        }
        let due = 2_000 + RETIRE_GRACE_MS;
        let mut retries = SweepRetries::new(SWEEP_INTERVAL);
        for _ in 0..2 {
            retries.begin_pass();
            for workspace in store.purgeable_workspaces(due, None, SWEEP_BATCH).await.unwrap() {
                retries.failed(workspace);
            }
            retries.end_pass();
        }
        let state = state(store.clone(), due);
        assert_eq!(sweep_retired_workspaces(&state, &mut retries).await.unwrap(), 1);
        assert_eq!(store.workspace_state(ORG, "proj-gone").await.unwrap(), None);
        assert_eq!(store.workspace_state(ORG, &stuck[0]).await.unwrap(), Some(WorkspaceState::Retired));
        assert_eq!(sweep_retired_workspaces(&state, &mut retries).await.unwrap(), SWEEP_BATCH);
    }

    #[tokio::test]
    async fn a_workspace_restored_before_its_purge_is_kept() {
        let store = seeded();
        store
            .change_workspace(ORG, "proj-gone", WorkspaceChange { expected_updated_at: 0, name: None, state: Some(WorkspaceState::Retired) }, admin(1_000))
            .await
            .unwrap();
        let due = 1_000 + RETIRE_GRACE_MS;
        assert_eq!(store.purgeable_workspaces(due, None, 10).await.unwrap().len(), 1);
        // Restored between the finder and the purge.
        store
            .change_workspace(ORG, "proj-gone", WorkspaceChange { expected_updated_at: 1_000, name: None, state: Some(WorkspaceState::Active) }, admin(due - 1))
            .await
            .unwrap();
        assert_eq!(store.purge_workspace(ORG, "proj-gone", due).await.unwrap(), None);
        assert_eq!(store.workspace_state(ORG, "proj-gone").await.unwrap(), Some(WorkspaceState::Active));
        assert_eq!(
            store.membership(ORG, "usr_member", Some("proj-gone")).await.unwrap().workspace_role,
            Some(WorkspaceRole::Member)
        );
    }
}
