//! Shared-session chat storage layer for the collaboration server.
//!
//! Defines request/record types and the storage trait implemented by both the
//! PostgreSQL store and the in-memory store for shared sessions, events, run
//! leases, invites, approval requests, break-glass grants, and authorization
//! audit logs.

use crate::admission::{self, Requirement};
use crate::rollout::FeatureKey;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use parking_lot::RwLock;
use tokio_postgres::Row;

use crate::chat::{
    authorize_session_action, SessionAction, SessionEvent, SessionIsolationScope, SessionMembership,
    SessionRole, RoomReplyMode, SessionStatus, SharedSession, ToolDetail,
};
use crate::store::{AuthorizationAuditEvent, AuthorizationContext, PgStore, StoreError};

/// Input record for creating a new shared collaboration chat session.
#[derive(Debug, Clone)]
pub struct NewSharedSession {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub title: String,
    pub status: SessionStatus,
    pub isolation_scope: SessionIsolationScope,
    pub created_by_user_id: String,
    pub now: i64,
    pub operation_id: String,
}

/// The operations a session remembers, so that a retry is answered with it:
/// the one that created it and the last that changed it.
#[derive(Debug, Clone)]
pub(crate) struct SessionOperations {
    created: String,
    last: String,
}

/// Input record for appending an event to a shared chat session timeline.
#[derive(Debug, Clone)]
pub struct NewSessionEvent {
    pub tool_detail_revision: Option<u64>,
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub kind: String,
    pub actor_kind: String,
    pub actor_id: String,
    pub actor_label: Option<String>,
    pub payload: serde_json::Value,
    pub now: i64,
    pub operation_id: String,
}

/// What is to change about a member. What is absent stays as it is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MemberChange {
    /// The role they have to have now for any of it to happen.
    pub expected_role: Option<SessionRole>,
    pub role: Option<SessionRole>,
    pub approver: Option<bool>,
    pub guest: Option<bool>,
}

/// A person's event to store.
#[derive(Debug, Clone)]
pub struct PersonEvent {
    pub event: NewSessionEvent,
    /// The shared attachments its message names.
    pub attachment_ids: Vec<String>,
    /// Checked as a line of its author's import, whose author and role are
    /// taken as they are: only an importing session takes it.
    pub imported: bool,
}

/// Active lease granting one user/device exclusive execution rights for a
/// shared chat run.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRunLease {
    pub id: String,
    pub session_id: String,
    /// Internal durable claim binding; legacy/direct leases have no queue item.
    #[serde(skip)]
    queue_item_id: Option<String>,
    pub run_id: String,
    pub holder_user_id: String,
    pub holder_device_id: String,
    pub status: String,
    pub token_expires_at: i64,
    pub heartbeat_expires_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input record for acquiring a new [`ChatRunLease`].
#[derive(Debug, Clone)]
pub struct NewChatRunLease {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub run_id: String,
    pub holder_user_id: String,
    pub holder_device_id: String,
    pub token_hash: String,
    pub token_expires_at: i64,
    pub heartbeat_expires_at: i64,
    pub now: i64,
    pub operation_id: String,
}

/// Summary of a session that currently has no owner, visible to organization
/// owners or admins with metadata only (never its title or content).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerlessSession {
    pub session_id: String,
    pub workspace_id: String,
    pub status: SessionStatus,
    pub created_by_user_id: String,
    pub member_count: usize,
    pub created_at: i64,
    pub updated_at: i64,
}

impl OwnerlessSession {
    fn of(session: &SharedSession, member_count: usize) -> Self {
        Self {
            session_id: session.id.clone(),
            workspace_id: session.workspace_id.clone(),
            status: session.status,
            created_by_user_id: session.created_by_user_id.clone(),
            member_count,
            created_at: session.created_at,
            updated_at: session.updated_at,
        }
    }
}

/// Most recently changed first, so a session vacated by today's offboarding
/// leads the list.
fn sort_ownerless(sessions: &mut [OwnerlessSession]) {
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.session_id.cmp(&b.session_id)));
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakGlassGrant {
    pub id: String,
    pub org_id: String,
    pub session_id: String,
    pub granted_to_user_id: String,
    pub reason: String,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
    pub created_at: i64,
}

/// The most emergency grants one session listing returns.
pub const BREAK_GLASS_LIST_CAP: usize = 50;

#[derive(Debug, Clone)]
pub struct NewBreakGlassGrant {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub granted_to_user_id: String,
    pub reason: String,
    pub expires_at: i64,
    pub created_at: i64,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionInvite {
    pub id: String,
    pub session_id: String,
    pub role: SessionRole,
    pub approver: bool,
    pub guest: bool,
    pub target_user_id: Option<String>,
    pub status: String,
    pub created_by_user_id: String,
    pub accepted_by_user_id: Option<String>,
    pub accepted_at: Option<i64>,
    pub expires_at: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatSessionInvite {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub token_hash: String,
    pub target_user_id: Option<String>,
    pub role: SessionRole,
    pub approver: bool,
    pub guest: bool,
    pub created_by_user_id: String,
    pub expires_at: i64,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatApprovalRequest {
    pub id: String,
    pub session_id: String,
    pub run_id: String,
    pub action: String,
    pub risk: String,
    pub requested_by_user_id: String,
    pub status: String,
    pub resolved_by_user_id: Option<String>,
    pub resolved_at: Option<i64>,
    pub expires_at: i64,
    pub created_at: i64,
    pub revision: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatApprovalRequest {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub run_id: String,
    pub action: String,
    pub risk: String,
    pub requested_by_user_id: String,
    pub expires_at: i64,
    pub now: i64,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub id: String,
    pub session_id: String,
    pub event_id: Option<String>,
    /// Where the bytes are: the current object's storage key, or the key a
    /// binary from before the object layer wrote them under.
    #[serde(skip_serializing)]
    pub object_key: String,
    /// The object holding the bytes, once uploaded (or adopted).
    #[serde(skip_serializing)]
    pub object_id: Option<String>,
    pub file_name: String,
    pub media_type: String,
    pub byte_length: i64,
    pub sha256: String,
    pub status: String,
    pub created_by_user_id: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatAttachment {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub object_key: String,
    pub file_name: String,
    pub media_type: String,
    pub byte_length: i64,
    pub sha256: String,
    pub created_by_user_id: String,
    pub now: i64,
}

/// The URL a message part names a shared-chat attachment by.
pub const SHARED_ATTACHMENT_URL_PREFIX: &str = "cognia://shared-attachment/";

/// The shared attachments a message payload's parts name, in order, once each.
pub fn shared_attachment_ids(payload: &serde_json::Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for part in payload
        .get("parts")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
    {
        if part.get("type").and_then(serde_json::Value::as_str) != Some("file") {
            continue;
        }
        let Some(id) = part
            .get("url")
            .and_then(serde_json::Value::as_str)
            .and_then(|url| url.strip_prefix(SHARED_ATTACHMENT_URL_PREFIX))
        else {
            continue;
        };
        if !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// An attachment refused for a message, with the attachment named.
fn attachment_refusal(reason: &str, attachment_id: &str) -> StoreError {
    conflict(serde_json::json!({ "reason": reason, "attachmentId": attachment_id }))
}

/// An attachment that now holds an uploaded object.
#[derive(Debug, Clone)]
pub struct AttachedObject {
    pub attachment: ChatAttachment,
    /// The storage key it held before, whose bytes are now to be reclaimed.
    pub replaced_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRunQueueItem {
    pub id: String,
    pub session_id: String,
    pub requested_by_user_id: String,
    pub payload: serde_json::Value,
    pub status: String,
    pub position: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewChatRunQueueItem {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub requested_by_user_id: String,
    pub payload: serde_json::Value,
    pub now: i64,
    pub operation_id: String,
}

/// A run's write identity; admission is repeated under each store's resource lock.
pub struct RunWrite<'a> {
    pub org_id: &'a str,
    pub session_id: &'a str,
    pub run_id: &'a str,
    pub token_hash: &'a str,
    pub now: i64,
}

impl<'a> RunWrite<'a> {
    fn event(input: &'a NewSessionEvent, run_id: &'a str, token_hash: &'a str) -> Self {
        Self {
            org_id: &input.org_id,
            session_id: &input.session_id,
            run_id,
            token_hash,
            now: input.now,
        }
    }
}

const LIVE_REQUIREMENTS: &[(FeatureKey, Requirement)] = &[
    (FeatureKey::SharedChatExecution, Requirement::Write),
    (FeatureKey::SharedChat, Requirement::Write),
];

fn run_requirements(input: &NewSessionEvent) -> Vec<(FeatureKey, Requirement)> {
    let mut requirements = vec![(FeatureKey::SharedChatExecution, event_requirement(input))];
    if input.kind.starts_with("message.") {
        requirements.push((FeatureKey::SharedChat, Requirement::Write));
    }
    requirements
}

fn require_tool_detail_manager(member: Option<&SessionMembership>) -> Result<(), StoreError> {
    if member.is_some_and(|m| matches!(m.role, SessionRole::Owner | SessionRole::Maintainer)) {
        Ok(())
    } else {
        Err(StoreError::Policy(
            "tool detail requires owner or maintainer".into(),
        ))
    }
}

fn require_room_settings_manager(member: Option<&SessionMembership>) -> Result<(), StoreError> {
    if member.is_some_and(|m| matches!(m.role, SessionRole::Owner | SessionRole::Maintainer)) {
        Ok(())
    } else {
        Err(StoreError::Policy(
            "room settings require owner or maintainer".into(),
        ))
    }
}

/// Whether a room-settings change leaves the session as it is.
fn room_settings_unchanged(
    session: &SharedSession,
    reply_mode: Option<RoomReplyMode>,
    instructions: Option<&str>,
) -> bool {
    reply_mode.is_none_or(|mode| mode == session.reply_mode)
        && instructions.is_none_or(|text| text == session.room_instructions)
}

fn check_tool_detail(session: &SharedSession, revision: Option<u64>) -> Result<(), StoreError> {
    if revision.is_some_and(|revision| revision < session.tool_detail_revision as u64) {
        return Err(conflict(serde_json::json!({
            "reason":"tool_detail_stale", "toolDetail":session.tool_detail,
            "toolDetailRevision":session.tool_detail_revision,
        })));
    }
    Ok(())
}

#[async_trait]
#[allow(clippy::too_many_arguments)]
pub trait ChatStore: Send + Sync {
    /// Validate one ephemeral publication; never inserts or updates a row.
    async fn admit_live_frame(
        &self,
        input: RunWrite<'_>,
        message_id: &str,
        tool_detail_revision: u64,
    ) -> Result<(), StoreError>;
    async fn admit_session_write(&self, org: &str, session: &str) -> Result<(), StoreError>;
    /// Read/drain delivery bypasses rollout while retaining the pinned contract.
    async fn admit_session_contract(&self, org: &str, session: &str) -> Result<(), StoreError>;
    async fn create_session(&self, input: NewSharedSession) -> Result<SharedSession, StoreError>;
    async fn list_sessions(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Vec<SharedSession>, StoreError>;
    /// The sequence of the newest event of each named session, 0 for one
    /// without any. A session this org does not have is absent.
    async fn session_last_sequences(
        &self,
        org_id: &str,
        session_ids: &[String],
    ) -> Result<std::collections::HashMap<String, i64>, StoreError>;
    async fn patch_session(
        &self,
        org_id: &str,
        session_id: &str,
        title: Option<&str>,
        status: Option<SessionStatus>,
        tool_detail: Option<(ToolDetail, &str)>,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError>;
    /// Change a shared room's reply mode and instructions (ADR-0177).
    /// Owners and maintainers only; bumps `revision` and
    /// `room_settings_revision`, never `policy_revision`: who may do what
    /// is unchanged.
    async fn patch_room_settings(
        &self,
        org_id: &str,
        session_id: &str,
        reply_mode: Option<RoomReplyMode>,
        instructions: Option<&str>,
        actor: &str,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError>;
    async fn delete_session_data(&self, org_id: &str, session_id: &str) -> Result<(), StoreError>;
    async fn effective_member(
        &self, org_id: &str, session_id: &str, user_id: &str,
    ) -> Result<Option<SessionMembership>, StoreError>;
    async fn visible_session(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
    ) -> Result<Option<(SharedSession, SessionMembership)>, StoreError>;
    async fn admin_session(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<SharedSession, StoreError>;
    async fn list_members(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionMembership>, StoreError>;
    async fn put_member(
        &self,
        org_id: &str,
        session_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: SessionRole,
        approver: bool,
        guest: bool,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError>;
    /// Change one member in place. A member whose role is no longer the expected
    /// one is a conflict with what they are.
    async fn change_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        change: MemberChange,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError>;
    async fn remove_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError>;
    /// `created_by_user_id` is the authenticated actor, reauthorized under the
    /// session lock; callers must not take that field from a client body.
    async fn create_invite(
        &self,
        input: NewChatSessionInvite,
    ) -> Result<ChatSessionInvite, StoreError>;
    async fn list_invites(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatSessionInvite>, StoreError>;
    async fn accept_invite(
        &self,
        org_id: &str,
        token_hash: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError>;
    /// Accept, by id, an invite that names `user_id` as its target (ADR-0207).
    /// An invite naming someone else or nobody, or one already used, revoked
    /// or expired, is [`StoreError::InvitationUnavailable`].
    async fn accept_targeted_invite(
        &self,
        org_id: &str,
        invite_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError>;
    async fn revoke_invite(
        &self,
        org_id: &str,
        session_id: &str,
        invite_id: &str,
    ) -> Result<ChatSessionInvite, StoreError>;
    async fn append_session_event(
        &self,
        input: NewSessionEvent,
    ) -> Result<SessionEvent, StoreError> {
        self.append_session_event_with_attachments(input, &[]).await
    }
    async fn append_session_event_with_attachments(
        &self,
        input: NewSessionEvent,
        attachment_ids: &[String],
    ) -> Result<SessionEvent, StoreError> {
        let input = PersonEvent { event: input, attachment_ids: attachment_ids.to_vec(), imported: false };
        let mut events = self.append_person_events(vec![input]).await?;
        events.pop().ok_or(StoreError::NotFound)
    }
    /// Append a person's events to one session and, in the same transaction,
    /// bind the shared attachments their messages name (audit F06): each
    /// pending one becomes available and points at the first event naming it,
    /// its object becomes referenced. Events are numbered in the order given.
    /// An event or an attachment that is refused refuses them all, so no
    /// reader ever sees a message whose attachment is not there yet. A retried
    /// operation is answered with the original event and binds nothing again.
    async fn append_person_events(&self, inputs: Vec<PersonEvent>) -> Result<Vec<SessionEvent>, StoreError>;
    async fn append_session_run_event(
        &self,
        input: NewSessionEvent,
        run_id: &str,
        token_hash: &str,
    ) -> Result<SessionEvent, StoreError>;
    async fn list_session_events(
        &self,
        org_id: &str,
        session_id: &str,
        after_sequence: i64,
        limit: i64,
    ) -> Result<Vec<SessionEvent>, StoreError>;
    async fn redacted_message_ids(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<String>, StoreError> {
        self.find_redactions(org_id, session_id, None).await
    }
    async fn find_redactions(
        &self,
        org_id: &str,
        session_id: &str,
        targets: Option<&[String]>,
    ) -> Result<Vec<String>, StoreError>;
    /// The events that created these messages, of those that were.
    async fn message_events(
        &self,
        org_id: &str,
        session_id: &str,
        message_ids: &[String],
    ) -> Result<Vec<SessionEvent>, StoreError>;
    async fn get_message_event(
        &self,
        org_id: &str,
        session_id: &str,
        message_id: &str,
    ) -> Result<SessionEvent, StoreError> {
        let found = self.message_events(org_id, session_id, &[message_id.to_owned()]).await?;
        found.into_iter().next().ok_or(StoreError::NotFound)
    }
    async fn acquire_run_lease(&self, input: NewChatRunLease) -> Result<ChatRunLease, StoreError>;
    async fn claim_run_queue(
        &self,
        input: NewChatRunLease,
        item_id: &str,
        takeover: bool,
    ) -> Result<(ChatRunLease, ChatRunQueueItem), StoreError>;
    async fn heartbeat_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        heartbeat_expires_at: i64,
        now: i64,
    ) -> Result<ChatRunLease, StoreError>;
    async fn release_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        now: i64,
        status: &str,
    ) -> Result<ChatRunLease, StoreError>;
    async fn active_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Option<ChatRunLease>, StoreError>;
    async fn validate_run_token(
        &self,
        org_id: &str,
        session_id: &str,
        run_id: &str,
        token_hash: &str,
        now: i64,
    ) -> Result<ChatRunLease, StoreError>;
    async fn enqueue_run_input(
        &self,
        input: NewChatRunQueueItem,
    ) -> Result<ChatRunQueueItem, StoreError>;
    async fn list_run_queue(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatRunQueueItem>, StoreError>;
    async fn cancel_run_queue_item(
        &self,
        org_id: &str,
        session_id: &str,
        item_id: &str,
        actor_user_id: &str,
        elevated: bool,
    ) -> Result<ChatRunQueueItem, StoreError>;
    /// Open an emergency read and record it in the authorization audit in
    /// the same commit: a grant whose audit row failed never exists. A
    /// replay of the same `operation_id` returns the stored grant and writes
    /// nothing.
    async fn create_break_glass_grant(
        &self,
        input: NewBreakGlassGrant,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError>;
    /// End an emergency read before it expires, audited in the same commit.
    /// Idempotent: a grant already revoked or expired is returned as it is
    /// and nothing is written. `NotFound` when the grant is not this
    /// session's.
    async fn revoke_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        now: i64,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError>;
    /// The session's emergency grants, newest first, at most
    /// [`BREAK_GLASS_LIST_CAP`].
    async fn list_break_glass_grants(&self, org_id: &str, session_id: &str) -> Result<Vec<BreakGlassGrant>, StoreError>;
    /// Sessions in the org that no member currently owns; deleting ones are
    /// skipped.
    async fn ownerless_sessions_in(
        &self, org_id: &str, workspace_id: Option<&str>,
    ) -> Result<Vec<OwnerlessSession>, StoreError>;
    /// How many live sessions each of `user_ids` holds the stored Owner role
    /// in: what offboarding them would hand on (F04 roster). People without
    /// one are absent. Deleting sessions are skipped.
    async fn owned_session_counts(&self, org_id: &str, user_ids: &[String]) -> Result<HashMap<String, usize>, StoreError>;
    /// Make `user_id` the owner of a session nobody owns, under the session
    /// lock, and commit `audit` with it: a takeover the audit cannot record
    /// does not happen. `Refused("session_has_owner")` when a member owns it
    /// again, `Policy` when the caller's standing may not be granted Owner.
    async fn reclaim_session_ownership(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        now: i64,
        audit: AuthorizationAuditEvent,
    ) -> Result<SessionMembership, StoreError>;
    async fn valid_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<BreakGlassGrant, StoreError>;
    async fn create_approval(
        &self,
        input: NewChatApprovalRequest,
    ) -> Result<ChatApprovalRequest, StoreError>;
    async fn list_approvals(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatApprovalRequest>, StoreError>;
    async fn get_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
    ) -> Result<ChatApprovalRequest, StoreError>;
    async fn resolve_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
        resolver_user_id: &str,
        status: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<ChatApprovalRequest, StoreError>;
    async fn create_attachment(
        &self,
        input: NewChatAttachment,
    ) -> Result<ChatAttachment, StoreError>;
    async fn get_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<ChatAttachment, StoreError>;
    async fn list_session_attachments(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatAttachment>, StoreError>;
    /// Bind a pending (or unavailable) attachment to `event_id`, which must
    /// name it, and reference its object. Committing an attachment already
    /// bound to the same event succeeds again, so clients that still commit
    /// after appending keep working.
    async fn commit_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        event_id: Option<&str>,
        now: i64,
    ) -> Result<ChatAttachment, StoreError>;
    /// Point a pending (or unavailable) attachment at a freshly uploaded
    /// object, letting go of any object it held before. An available
    /// attachment from before the object layer may adopt the object
    /// registered under its own key.
    async fn attach_object(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        object_id: &str,
        storage_key: &str,
        now: i64,
    ) -> Result<AttachedObject, StoreError>;
    /// A published message names this attachment but its bytes cannot be
    /// verified: readers get a placeholder instead of being blocked.
    async fn mark_attachment_unavailable(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError>;
    /// The earliest message event that names the attachment.
    async fn attachment_reference_event(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<Option<SessionEvent>, StoreError>;
    /// Mark it deleted and release its object. The returned attachment's
    /// `object_key` is the key whose bytes are now queued for deletion.
    async fn delete_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError>;
}

#[derive(Default)]
pub(crate) struct MemoryTables {
    pub(crate) sessions: HashMap<String, SharedSession>,
    memberships: HashMap<(String, String), SessionMembership>,
    events: HashMap<String, Vec<SessionEvent>>,
    leases: HashMap<String, (ChatRunLease, String, String, String)>,
    invites: HashMap<String, (ChatSessionInvite, String, String)>,
    approvals: HashMap<String, (ChatApprovalRequest, String, String)>,
    pub(crate) attachments: HashMap<String, (ChatAttachment, String)>,
    queue: HashMap<String, (ChatRunQueueItem, String, String)>,
    break_glass: HashMap<String, (BreakGlassGrant, String, String)>,
    /// By session.
    operations: HashMap<String, SessionOperations>,
}

/// Drop a shared conversation and everything that hangs off it, as the
/// `chat_sessions` cascade does: its attachments release their objects
/// (migration 0021's trigger) at `now`.
pub(crate) fn memory_drop_session(tables: &mut crate::store::Tables, session_id: &str, now: i64) {
    let released: Vec<String> = tables
        .chat.attachments
        .values()
        .filter(|(attachment, _)| attachment.session_id == session_id)
        .filter_map(|(attachment, _)| attachment.object_id.clone())
        .collect();
    for object in released {
        crate::object_layer::memory::delete_object(tables, &object, now);
    }
    if let Some(session) = tables.chat.sessions.remove(session_id) {
        crate::session_files::memory_forget_session(&mut tables.session_files, &session.org_id, session_id);
    }
    tables
        .chat.memberships
        .retain(|(stored_session, _), _| stored_session != session_id);
    tables.chat.events.remove(session_id);
    tables.chat.operations.remove(session_id);
    tables
        .chat.leases
        .retain(|_, (lease, _, _, _)| lease.session_id != session_id);
    tables
        .chat.invites
        .retain(|_, (invite, _, _)| invite.session_id != session_id);
    tables
        .chat.approvals
        .retain(|_, (approval, _, _)| approval.session_id != session_id);
    tables
        .chat.attachments
        .retain(|_, (attachment, _)| attachment.session_id != session_id);
    tables
        .chat.queue
        .retain(|_, (item, _, _)| item.session_id != session_id);
    tables
        .chat.break_glass
        .retain(|_, (grant, _, _)| grant.session_id != session_id);
}

/// The part of accepting an invite both lookups share: the invite is still
/// usable and, if it names someone, names this caller.
fn accept_stored_invite(
    tables: &mut crate::store::Tables,
    invite_id: &str,
    user_id: &str,
    now: i64,
) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
    let (invite, _, _) = tables
        .chat.invites
        .get(invite_id)
        .ok_or(StoreError::InvitationUnavailable)?;
    if invite.status != "pending"
        || invite.expires_at <= now
        || invite
            .target_user_id
            .as_ref()
            .is_some_and(|target| target != user_id)
    {
        return Err(StoreError::InvitationUnavailable);
    }
    let session = tables.chat.sessions.get(&invite.session_id).ok_or(StoreError::InvitationUnavailable)?;
    if !can_act(memory_member(tables, &session.org_id, &invite.session_id, &invite.created_by_user_id).as_ref(), SessionAction::ManageMembers) {
        return Err(StoreError::InvitationUnavailable);
    }
    if tables.member_paused(&session.org_id, user_id) {
        return Err(StoreError::InvitationUnavailable);
    }
    if tables.authorization_audit.iter().any(|event| event.org_id == session.org_id
        && event.action == "org.member.offboarded" && event.target_user_id.as_deref() == Some(user_id)
        && event.created_at >= invite.created_at) {
        return Err(StoreError::InvitationUnavailable);
    }
    admission::memory_chat(tables, &session.org_id, &invite.session_id, FeatureKey::SharedChat, Requirement::Write)?;
    let invite_snapshot = invite.clone();
    let session = tables
        .chat.sessions
        .get_mut(&invite_snapshot.session_id)
        .ok_or(StoreError::InvitationUnavailable)?;
    session.policy_revision += 1;
    session.updated_at = now;
    let membership = SessionMembership {
        session_id: invite_snapshot.session_id.clone(),
        user_id: user_id.to_owned(),
        role: invite_snapshot.role,
        approver: invite_snapshot.approver,
        guest: invite_snapshot.guest,
        display_name: None,
        created_at: now,
        updated_at: now,
    };
    let membership = tables
        .chat.memberships
        .entry((invite_snapshot.session_id.clone(), user_id.to_owned()))
        .or_insert(membership)
        .clone();
    let (invite, _, _) = tables
        .chat.invites
        .get_mut(invite_id)
        .ok_or(StoreError::InvitationUnavailable)?;
    invite.status = "accepted".into();
    invite.accepted_by_user_id = Some(user_id.to_owned());
    invite.accepted_at = Some(now);
    Ok((invite.clone(), membership))
}

/// The attachments the new events name, each with the first event naming it.
fn attachments_to_bind(inputs: &[PersonEvent], new: &[usize]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut named = Vec::new();
    for input in new.iter().map(|&at| &inputs[at]) {
        for id in &input.attachment_ids {
            if seen.insert(id) {
                named.push((id.clone(), input.event.id.clone()));
            }
        }
    }
    named
}

/// The pending attachments among those a person's messages name, each with
/// its object. Already available attachments of the same session are fine as
/// they are (a correction names the original's attachments again).
fn memory_bindable_attachments(
    tables: &crate::store::Tables,
    input: &NewSessionEvent,
    named: &[(String, String)],
) -> Result<Vec<(String, String)>, StoreError> {
    let mut pending = Vec::new();
    for (id, _) in named {
        let (attachment, _) = tables
            .chat.attachments
            .get(id)
            .filter(|(attachment, org)| org == &input.org_id && attachment.session_id == input.session_id)
            .ok_or_else(|| attachment_refusal("attachment_unknown", id))?;
        match attachment.status.as_str() {
            "available" => {}
            "pending" => {
                if attachment.created_by_user_id != input.actor_id {
                    return Err(attachment_refusal("attachment_not_owned", id));
                }
                match &attachment.object_id {
                    Some(object) if tables
                        .objects
                        .objects
                        .get(object)
                        .is_some_and(|stored| stored.status == crate::object_layer::ObjectStatus::Stored) =>
                    {
                        pending.push((id.clone(), object.clone()));
                    }
                    _ => return Err(attachment_refusal("attachment_upload_incomplete", id)),
                }
            }
            _ => return Err(attachment_refusal("attachment_unavailable", id)),
        }
    }
    Ok(pending)
}

#[derive(Clone, Default)]
pub struct InMemoryChatStore {
    pub(crate) tables: Arc<RwLock<crate::store::Tables>>,
}

impl InMemoryChatStore {
    pub fn from_store(store: &crate::store::InMemoryStore) -> Self {
        Self { tables: store.tables.clone() }
    }
    pub fn audit_standing(&self, apply: bool, batch_size: usize, now: i64) -> Result<crate::standing_audit::StandingAudit, StoreError> {
        if batch_size == 0 || batch_size > 10_000 {
            return Err(StoreError::Policy("batch-size must be between 1 and 10000".into()));
        }
        let mut keys: Vec<_> = self.tables.read().chat.memberships.keys().cloned().collect();
        keys.sort();
        let mut report = crate::standing_audit::StandingAudit::default();
        let context = crate::standing_audit::operator_context(now);
        for batch in keys.chunks(batch_size) {
            let mut tables = self.tables.write();
            for (session_id, user_id) in batch {
                let Some(member) = tables.chat.memberships.get(&(session_id.clone(), user_id.clone())).filter(|m| !m.guest).cloned() else { continue };
                let org = tables.chat.sessions.get(session_id).ok_or(StoreError::NotFound)?.org_id.clone();
                let effective = memory_member(&tables, &org, session_id, user_id);
                if report.record(&org, &member, effective.as_ref()) && apply
                    && memory_cleanup_member(&mut tables, &org, session_id, user_id, false, false, &context) {
                    report.applied += 1;
                }
            }
        }
        Ok(report)
    }

    fn admit_run_write(
        tables: &crate::store::Tables,
        input: &RunWrite<'_>,
        requirements: &[(FeatureKey, Requirement)],
    ) -> Result<(), StoreError> {
        let holder = tables
            .chat
            .leases
            .values()
            .find(|(lease, org, token, _)| {
                org == input.org_id
                    && lease.session_id == input.session_id
                    && lease.run_id == input.run_id
                    && token == input.token_hash
                    && lease.status == "active"
                    && lease.token_expires_at > input.now
                    && lease.heartbeat_expires_at > input.now
            })
            .map(|(lease, _, _, _)| lease.holder_user_id.clone())
            .ok_or(StoreError::NotFound)?;
        if !can_act(
            memory_member(tables, input.org_id, input.session_id, &holder).as_ref(),
            SessionAction::StartRun,
        ) {
            return Err(StoreError::NotFound);
        }
        for &(feature, requirement) in requirements {
            admission::memory_chat(tables, input.org_id, input.session_id, feature, requirement)?;
        }
        Ok(())
    }

    pub fn new() -> Self {
        Self::default()
    }
}

fn conflict(value: impl serde::Serialize) -> StoreError {
    StoreError::Conflict(serde_json::to_value(value).unwrap_or_default())
}

fn event_feature(input: &NewSessionEvent) -> FeatureKey {
    if input.kind.starts_with("run.") || input.kind.starts_with("approval.") {
        FeatureKey::SharedChatExecution
    } else { FeatureKey::SharedChat }
}

fn event_requirement(input: &NewSessionEvent) -> Requirement {
    match input.kind.as_str() {
        "run.completed" | "run.failed" | "run.cancelled" => Requirement::ContractOnly,
        "approval.resolved" if input.payload.get("status").and_then(|v| v.as_str()) == Some("denied") => Requirement::ContractOnly,
        "run.started" => Requirement::New,
        _ => Requirement::Write,
    }
}

/// A retried creation is answered with the session it made. The same operation
/// in another workspace or by another person is not that retry.
fn replay_session(existing: SharedSession, input: &NewSharedSession) -> Result<SharedSession, StoreError> {
    if existing.workspace_id != input.workspace_id || existing.created_by_user_id != input.created_by_user_id {
        return Err(StoreError::Refused("operation_reused"));
    }
    Ok(existing)
}

fn replay_event(
    existing: SessionEvent,
    input: &NewSessionEvent,
) -> Result<SessionEvent, StoreError> {
    // IDs, timestamps and display labels can be regenerated on retry. The
    // authenticated identity and the immutable operation must remain identical.
    if existing.kind != input.kind
        || existing.actor_kind != input.actor_kind
        || existing.actor_id != input.actor_id
        || existing.payload != input.payload
    {
        return Err(conflict(
            serde_json::json!({"reason":"operation_id_conflict"}),
        ));
    }
    Ok(existing)
}

/// The message an event of `kind` is about, by the field that names it.
fn message_of<'a>(event: (&str, &'a serde_json::Value), kind: &str, field: &str) -> Option<&'a str> {
    let (event_kind, payload) = event;
    if event_kind != kind {
        return None;
    }
    payload.get(field).and_then(serde_json::Value::as_str)
}

fn created_message<'a>(kind: &str, payload: &'a serde_json::Value) -> Option<&'a str> {
    message_of((kind, payload), "message.created", "messageId")
}

fn corrected_message<'a>(kind: &str, payload: &'a serde_json::Value) -> Option<&'a str> {
    message_of((kind, payload), "message.corrected", "targetMessageId")
}

/// The event each of `inputs` is answered with when they are stored in order,
/// and the places of the new ones, which are numbered from `first_sequence`.
/// The rest are retries. `stored` has to hold the session's events of the same
/// operations, those that created the same messages, and the redactions of the
/// messages that are corrected.
fn plan_append(
    stored: &[SessionEvent],
    inputs: &[&NewSessionEvent],
    first_sequence: i64,
) -> Result<(Vec<SessionEvent>, Vec<usize>), StoreError> {
    let mut events: Vec<SessionEvent> = Vec::with_capacity(inputs.len());
    let mut new: Vec<usize> = Vec::new();
    for (index, input) in inputs.iter().enumerate() {
        let known = |wanted: &dyn Fn(&SessionEvent) -> bool| {
            stored.iter().chain(new.iter().map(|&at| &events[at])).find(|event| wanted(event)).cloned()
        };
        if let Some(target) = corrected_message(&input.kind, &input.payload) {
            let redacts = |event: &SessionEvent| {
                message_of((&event.kind, &event.payload), "message.redacted", "targetMessageId") == Some(target)
            };
            if known(&redacts).is_some() {
                return Err(conflict(serde_json::json!({"reason":"message_redacted"})));
            }
        }
        if let Some(existing) = known(&|event| event.operation_id == input.operation_id) {
            events.push(replay_event(existing, input)?);
            continue;
        }
        if let Some(message) = created_message(&input.kind, &input.payload) {
            if let Some(existing) = known(&|event| created_message(&event.kind, &event.payload) == Some(message)) {
                return Err(conflict(existing));
            }
        }
        let event = SessionEvent {
            id: input.id.clone(),
            session_id: input.session_id.clone(),
            sequence: first_sequence + new.len() as i64,
            kind: input.kind.clone(),
            actor_kind: input.actor_kind.clone(),
            actor_id: input.actor_id.clone(),
            actor_label: input.actor_label.clone(),
            payload: input.payload.clone(),
            created_at: input.now,
            operation_id: input.operation_id.clone(),
        };
        new.push(index);
        events.push(event);
    }
    Ok((events, new))
}

/// A line of an import is only new while the session is being imported. What
/// landed before it was activated is still answered to a retry.
fn require_importing(status: SessionStatus, inputs: &[PersonEvent], new: &[usize]) -> Result<(), StoreError> {
    if status != SessionStatus::Importing && new.iter().any(|&at| inputs[at].imported) {
        return Err(StoreError::Refused("session_not_importing"));
    }
    Ok(())
}

fn replay_queue(
    existing: ChatRunQueueItem,
    input: &NewChatRunQueueItem,
) -> Result<ChatRunQueueItem, StoreError> {
    let mut payload = input.payload.clone();
    if let Some(payload) = payload.as_object_mut() {
        // The server freezes this boundary on the first enqueue. New events
        // must neither invalidate a retry nor move its execution context.
        payload.remove("contextSequence");
        if let Some(boundary) = existing.payload.get("contextSequence") {
            payload.insert("contextSequence".into(), boundary.clone());
        }
    }
    if existing.requested_by_user_id != input.requested_by_user_id || existing.payload != payload {
        return Err(conflict(
            serde_json::json!({"reason":"operation_id_conflict"}),
        ));
    }
    Ok(existing)
}

pub(crate) fn memory_member(
    tables: &crate::store::Tables, org_id: &str, session_id: &str, user_id: &str,
) -> Option<SessionMembership> {
    let session = tables.chat.sessions.get(session_id).filter(|s| s.org_id == org_id)?;
    let member = tables.chat.memberships.get(&(session_id.to_owned(), user_id.to_owned()))?;
    crate::chat::cap_session_member(member.clone(), memory_standing(tables, org_id, &session.workspace_id, user_id))
}

fn authorize_member_change(
    actor: Option<&SessionMembership>, existing: Option<SessionRole>, requested: SessionRole,
) -> Result<(), StoreError> {
    if !can_act(actor, SessionAction::ManageMembers)
        || !actor.is_some_and(|actor| crate::chat::can_change_member_role(actor.role, existing, requested)) {
        return Err(StoreError::Policy("session member management revoked".into()));
    }
    Ok(())
}

/// What a member becomes, decided on what they are while the write's lock is
/// held.
fn changed_member(
    actor: Option<&SessionMembership>, current: Option<SessionMembership>, change: MemberChange, now: i64,
) -> Result<SessionMembership, StoreError> {
    if !can_act(actor, SessionAction::ManageMembers) {
        return Err(StoreError::Policy("session member management revoked".into()));
    }
    let current = current.ok_or(StoreError::NotFound)?;
    if change.expected_role.is_some_and(|expected| expected != current.role) {
        return Err(conflict(current));
    }
    Ok(SessionMembership {
        role: change.role.unwrap_or(current.role),
        approver: change.approver.unwrap_or(current.approver),
        guest: change.guest.unwrap_or(current.guest),
        updated_at: now,
        ..current
    })
}

/// A member as they are stored: owners and maintainers always approve, and a
/// guest is neither and never does.
fn storable_member(member: SessionMembership) -> Result<SessionMembership, StoreError> {
    let senior = matches!(member.role, SessionRole::Owner | SessionRole::Maintainer);
    if member.guest && (senior || member.approver) {
        return Err(StoreError::Policy("guest capability ceiling".into()));
    }
    Ok(SessionMembership { approver: member.approver || senior, ..member })
}

fn authorize_member_removal(
    actor: Option<&SessionMembership>, actor_user_id: &str, target_user_id: &str, existing: Option<SessionRole>,
) -> Result<(), StoreError> {
    // Leaving one's own session remains a read-level operation. Removing
    // somebody else requires current management standing under this lock.
    let action = if actor_user_id == target_user_id { SessionAction::Read } else { SessionAction::ManageMembers };
    if !can_act(actor, action) || (existing == Some(SessionRole::Owner) && !actor.is_some_and(|m| m.role == SessionRole::Owner)) {
        return Err(StoreError::Policy("session member management revoked".into()));
    }
    Ok(())
}

/// Whether the write leaves the role a member has now as it is, so that it
/// grants nothing.
fn keeps_grant(current: Option<&SessionMembership>, next: &SessionMembership) -> bool {
    current.is_some_and(|current| (current.role, current.guest) == (next.role, next.guest))
}

fn grant_role_allowed(
    standing: Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess>, role: SessionRole, guest: bool,
) -> bool {
    if guest { return matches!(role, SessionRole::Viewer | SessionRole::Member); }
    standing.is_some_and(|standing| crate::chat::session_role_rank(role) <= crate::chat::session_role_rank(crate::chat::session_grant_role_ceiling(standing)))
}

fn memory_standing(
    tables: &crate::store::Tables, org_id: &str, workspace_id: &str, user_id: &str,
) -> Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess> {
    let org = tables.active_org_role(org_id, user_id);
    let workspace = tables.active_workspace_role(org_id, workspace_id, user_id, tables.now_ms());
    cognia_tenant_auth::membership::resolve_workspace_access(org, workspace)
}

async fn pg_grant_allowed(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, session_id: &str, user_id: &str, role: SessionRole, guest: bool,
) -> Result<bool, StoreError> {
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    if guest {
        return Ok(!crate::store::pg_member_paused(tx, org_id, user_id).await?
            && grant_role_allowed(None, role, true));
    }
    let now = crate::store::wall_clock_ms();
    let row = tx.query_opt("SELECT om.role AS org_role, wm.role AS workspace_role FROM chat_sessions s LEFT JOIN org_memberships om ON om.org_id=s.org_id AND om.user_id=$3 AND om.paused_at IS NULL LEFT JOIN unpaused_workspace_memberships wm ON wm.org_id=s.org_id AND wm.workspace_id=s.workspace_id AND wm.user_id=$3 AND (wm.expires_at IS NULL OR wm.expires_at > $4) WHERE s.org_id=$1 AND s.id=$2", &[&org_id,&session_id,&user_id,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
    let org = row.get::<_, Option<String>>("org_role").map(|s| OrgRole::parse(&s).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()?;
    let workspace = row.get::<_, Option<String>>("workspace_role").map(|s| WorkspaceRole::parse(&s).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()?;
    Ok(grant_role_allowed(cognia_tenant_auth::membership::resolve_workspace_access(org, workspace), role, false))
}

fn can_act(member: Option<&SessionMembership>, action: SessionAction) -> bool {
    authorize_session_action(member, action, 0).allowed
}

/// Store `member` if the actor may make them that.
fn memory_write_member(
    tables: &mut crate::store::Tables, org_id: &str, member: SessionMembership, actor_user_id: &str, now: i64,
) -> Result<SessionMembership, StoreError> {
    let member = storable_member(member)?;
    let (session_id, user_id) = (member.session_id.clone(), member.user_id.clone());
    let workspace_id = tables.chat.sessions.get(&session_id).ok_or(StoreError::NotFound)?.workspace_id.clone();
    let stored = tables.chat.memberships.get(&(session_id.clone(), user_id.clone())).map(|stored| stored.role);
    let actor = memory_member(tables, org_id, &session_id, actor_user_id);
    authorize_member_change(actor.as_ref(), stored, member.role)?;
    admission::memory_chat(tables, org_id, &session_id, FeatureKey::SharedChat, Requirement::Write)?;
    if !keeps_grant(memory_member(tables, org_id, &session_id, &user_id).as_ref(), &member)
        && (tables.member_paused(org_id, &user_id)
            || !grant_role_allowed(memory_standing(tables, org_id, &workspace_id, &user_id), member.role, member.guest)) {
        return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
    }
    if stored == Some(SessionRole::Owner) && member.role != SessionRole::Owner {
        let owners = tables
            .chat.memberships
            .values()
            .filter(|other| other.session_id == session_id && other.role == SessionRole::Owner)
            .count();
        if owners <= 1 {
            return Err(StoreError::Policy("last owner cannot be demoted".into()));
        }
    }
    tables.chat.memberships.insert((session_id.clone(), user_id.clone()), member);
    let session = tables.chat.sessions.get_mut(&session_id).ok_or(StoreError::NotFound)?;
    session.policy_revision += 1;
    session.updated_at = now;
    revoke_member_work(tables, org_id, &session_id, &user_id, now);
    memory_member(tables, org_id, &session_id, &user_id).ok_or(StoreError::NotFound)
}

fn revoke_member_work(
    tables: &mut crate::store::Tables,
    org_id: &str,
    session_id: &str,
    user_id: &str,
    now: i64,
) {
    let membership = memory_member(tables, org_id, session_id, user_id);
    crate::session_files::memory_revoke_member_files(tables, org_id, session_id, user_id, membership.as_ref(), now);
    let can_execute = can_act(membership.as_ref(), SessionAction::StartRun);
    let can_post = can_act(membership.as_ref(), SessionAction::Post);
    if !can_execute {
        for (lease, org, _, _) in tables.chat.leases.values_mut() {
            if org == org_id
                && lease.session_id == session_id
                && lease.holder_user_id == user_id
                && matches!(lease.status.as_str(), "active" | "paused")
            {
                lease.status = "failed".into();
                lease.updated_at = now;
            }
        }
    }
    if !can_post {
        for (item, org, _) in tables.chat.queue.values_mut() {
            if org == org_id
                && item.session_id == session_id
                && item.requested_by_user_id == user_id
                && item.status == "queued"
            {
                item.status = "cancelled".into();
            }
        }
    }
}

pub(crate) async fn pg_member(
    tx: &tokio_postgres::Transaction<'_>,
    org_id: &str,
    session_id: &str,
    user_id: &str,
) -> Result<Option<SessionMembership>, StoreError> {
    let row = tx.query_opt(&format!("SELECT {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.org_id=$1 AND m.session_id=$2 AND m.user_id=$3"), &[&org_id, &session_id, &user_id])
        .await.map_err(|e| StoreError::Database(e.to_string()))?;
    row.as_ref().map(effective_member_from_row).transpose().map(Option::flatten)
}

pub(crate) fn memory_revoke_offboarded_invites(tables: &mut crate::store::Tables, org_id: &str, user_id: &str) {
    for (invite, org, _) in tables.chat.invites.values_mut() {
        if org == org_id && invite.status == "pending"
            && (invite.target_user_id.as_deref() == Some(user_id) || invite.created_by_user_id == user_id) {
            invite.status = "revoked".into();
        }
    }
}

/// Drain concurrent acceptances before offboarding scans memberships. This
/// transaction-wide barrier precedes row locks; session remains the first row
/// locked by acceptance. Later acceptances see the committed audit fence.
pub(crate) async fn pg_lock_invite_standing(tx: &tokio_postgres::Transaction<'_>, org_id: &str, offboarding: bool) -> Result<(), StoreError> {
    let function = if offboarding { "pg_advisory_xact_lock" } else { "pg_advisory_xact_lock_shared" };
    tx.query_one(&format!("SELECT {function}(hashtextextended('cognia.collab.invite-standing:' || $1::text, 0))"), &[&org_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    Ok(())
}

pub(crate) fn memory_cleanup_standing(
    tables: &mut crate::store::Tables, org_id: &str, workspace_id: Option<&str>,
    user_id: &str, remove: bool, context: &AuthorizationContext,
) -> Vec<String> {
    // Pausing and offboarding remove session access, including guest seats.
    // Workspace changes and legacy audits preserve Guest memberships.
    let mut ids: Vec<_> = tables.chat.sessions.values().filter(|s| {
        s.org_id == org_id && workspace_id.is_none_or(|w| s.workspace_id == w)
            && tables.chat.memberships.get(&(s.id.clone(), user_id.to_owned())).is_some_and(|m| remove || !m.guest)
    }).map(|s| s.id.clone()).collect();
    ids.sort();
    // Untouched when the standing still yields the same membership: no revision
    // bump and no ticket revocation for someone who lost nothing.
    ids.into_iter().filter(|id| memory_cleanup_member(tables, org_id, id, user_id, remove, false, context)).collect()
}

fn memory_cleanup_member(
    tables: &mut crate::store::Tables, org_id: &str, session_id: &str,
    user_id: &str, remove: bool, touch_unchanged: bool, context: &AuthorizationContext,
) -> bool {
    let now = context.now;
    let key = (session_id.to_owned(), user_id.to_owned());
    let Some(current) = tables.chat.memberships.get(&key).filter(|m| remove || !m.guest).cloned() else { return false };
    let effective = if remove { None } else { memory_member(tables, org_id, session_id, user_id) };
    if !touch_unchanged && effective.as_ref() == Some(&current) { return false; }
    let removed = effective.is_none();
    let lost = lost_ownership(&current, effective.as_ref());
    match effective {
        Some(mut member) => {
            member.updated_at = now;
            tables.chat.memberships.insert(key, member);
        }
        None => { tables.chat.memberships.remove(&key); }
    }
    if let Some(session) = tables.chat.sessions.get_mut(session_id) {
        session.policy_revision += 1;
        session.updated_at = now;
    }
    revoke_member_work(tables, org_id, session_id, user_id, now);
    if removed {
        for (invite, org, _) in tables.chat.invites.values_mut() {
            if org == org_id && invite.session_id == session_id && invite.created_by_user_id == user_id && invite.status == "pending" {
                invite.status = "revoked".into();
            }
        }
    }
    if lost {
        memory_keep_session_owner(tables, org_id, session_id, user_id, context);
    }
    true
}

/// True when a standing change took ownership away from this member.
fn lost_ownership(stored: &SessionMembership, effective: Option<&SessionMembership>) -> bool {
    stored.role == SessionRole::Owner && effective.is_none_or(|member| member.role != SessionRole::Owner)
}

/// What a session that lost its last effective owner does next (plan §7, F4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OwnerPlan {
    /// Another member still owns it; nothing changes.
    Owned,
    /// Ownership passes to this member, who held `previous` until now.
    Heir { user_id: String, previous: SessionRole },
    /// Nobody may be granted Owner: the session waits for an org owner or
    /// admin to reclaim it.
    Vacant,
}

/// Decide who keeps a session owned once a standing change has removed or
/// capped an owner. `members` are the stored rows with each holder's current
/// workspace standing. The heir is a non-guest whose standing may be granted
/// Owner (a workspace maintainer, or an org owner or admin), so succession
/// never grants more than a manager could: highest session role first, then
/// the longest-standing member, then user id.
pub(crate) fn owner_plan(
    members: &[(SessionMembership, Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess>)],
) -> OwnerPlan {
    let effective: Vec<_> = members.iter()
        .filter_map(|(member, standing)| crate::chat::cap_session_member(member.clone(), *standing).map(|capped| (capped, *standing)))
        .collect();
    if effective.iter().any(|(member, _)| member.role == SessionRole::Owner) {
        return OwnerPlan::Owned;
    }
    effective.iter()
        .filter(|(member, standing)| !member.guest && grant_role_allowed(*standing, SessionRole::Owner, false))
        .max_by(|(a, _), (b, _)| crate::chat::session_role_rank(a.role).cmp(&crate::chat::session_role_rank(b.role))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| b.user_id.cmp(&a.user_id)))
        .map_or(OwnerPlan::Vacant, |(member, _)| OwnerPlan::Heir { user_id: member.user_id.clone(), previous: member.role })
}

/// The audit row for a succession or a vacancy, in the standing change's own
/// context (actor, reason, request).
pub(crate) fn owner_plan_audit(
    org_id: &str, workspace_id: &str, session_id: &str, departed_user_id: &str,
    plan: &OwnerPlan, context: &AuthorizationContext,
) -> Option<AuthorizationAuditEvent> {
    let (action, target, old_role, new_role) = match plan {
        OwnerPlan::Owned => return None,
        OwnerPlan::Heir { user_id, previous } => ("session.ownership.succeeded", user_id.as_str(), previous.as_str(), Some("owner".to_owned())),
        OwnerPlan::Vacant => ("session.ownership.vacated", departed_user_id, "owner", None),
    };
    Some(AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()),
        org_id: org_id.to_owned(),
        workspace_id: Some(workspace_id.to_owned()),
        actor_user_id: context.actor_user_id.clone(),
        target_user_id: Some(target.to_owned()),
        invitation_id: None,
        action: action.to_owned(),
        old_role: Some(old_role.to_owned()),
        new_role,
        reason: context.reason.clone(),
        request_id: context.request_id.clone(),
        grant_id: context.grant_id.clone(),
        source: serde_json::json!({
            "resourceType": "chat_session",
            "resourceId": session_id,
            "departedUserId": departed_user_id,
            "allowed": true,
        }),
        created_at: context.now,
    })
}

fn memory_members_with_standing(
    tables: &crate::store::Tables, org_id: &str, session: &SharedSession,
) -> Vec<(SessionMembership, Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess>)> {
    let mut members: Vec<_> = tables.chat.memberships.values()
        .filter(|member| member.session_id == session.id)
        .map(|member| (member.clone(), memory_standing(tables, org_id, &session.workspace_id, &member.user_id)))
        .collect();
    members.sort_by(|(a, _), (b, _)| a.user_id.cmp(&b.user_id));
    members
}

fn memory_keep_session_owner(
    tables: &mut crate::store::Tables, org_id: &str, session_id: &str, departed_user_id: &str,
    context: &AuthorizationContext,
) {
    let Some(session) = tables.chat.sessions.get(session_id).cloned() else { return };
    let workspace_id = session.workspace_id.clone();
    let plan = owner_plan(&memory_members_with_standing(tables, org_id, &session));
    if let OwnerPlan::Heir { user_id, .. } = &plan {
        if let Some(member) = tables.chat.memberships.get_mut(&(session_id.to_owned(), user_id.clone())) {
            member.role = SessionRole::Owner;
            member.approver = true;
            member.updated_at = context.now;
        }
        if let Some(session) = tables.chat.sessions.get_mut(session_id) {
            session.policy_revision += 1;
            session.updated_at = context.now;
        }
    }
    if let Some(event) = owner_plan_audit(org_id, &workspace_id, session_id, departed_user_id, &plan, context) {
        tables.authorization_audit.push(event);
    }
}

pub(crate) async fn pg_cleanup_standing(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, workspace_id: Option<&str>,
    user_id: &str, remove: bool, context: &AuthorizationContext,
) -> Result<Vec<String>, StoreError> {
    // Lock the entire affected set before deleting any membership, always in
    // session-id order, matching invite acceptance and queue claim.
    let rows = tx.query("SELECT s.id FROM chat_sessions s WHERE s.org_id=$1 AND ($2::text IS NULL OR s.workspace_id=$2) AND EXISTS (SELECT 1 FROM chat_session_memberships m WHERE m.org_id=s.org_id AND m.session_id=s.id AND m.user_id=$3 AND ($4 OR NOT m.guest)) ORDER BY s.id FOR UPDATE OF s", &[&org_id,&workspace_id,&user_id,&remove]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    let mut affected = Vec::new();
    for row in rows {
        let id: String = row.get(0);
        // Untouched when the standing still yields the same membership: no
        // revision bump and no ticket revocation for someone who lost nothing.
        if pg_cleanup_member(tx, org_id, &id, user_id, remove, false, context).await? {
            affected.push(id);
        }
    }
    Ok(affected)
}

pub(crate) async fn pg_cleanup_member(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, session_id: &str,
    user_id: &str, remove: bool, touch_unchanged: bool, context: &AuthorizationContext,
) -> Result<bool, StoreError> {
    let now = context.now;
    let row = tx.query_opt(&format!("SELECT {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.org_id=$1 AND m.session_id=$2 AND m.user_id=$3 AND ($4 OR NOT m.guest)"), &[&org_id,&session_id,&user_id,&remove]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    let Some(row) = row else { return Ok(false) };
    let current = member_from_row(&row)?;
    let effective = if remove { None } else { effective_member_from_row(&row)? };
    if !touch_unchanged && effective.as_ref() == Some(&current) { return Ok(false); }
    match &effective {
        Some(member) => {
            tx.execute("UPDATE chat_session_memberships SET role=$4,approver=$5,updated_at=$6 WHERE org_id=$1 AND session_id=$2 AND user_id=$3", &[&org_id,&session_id,&user_id,&member.role.as_str(),&member.approver,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        }
        None => {
            tx.execute("DELETE FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND user_id=$3", &[&org_id,&session_id,&user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        }
    }
    tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id,&session_id,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    pg_revoke_member_work(tx, org_id, session_id, user_id, effective.as_ref(), now).await?;
    if effective.is_none() {
        tx.execute("UPDATE chat_session_invites SET status='revoked' WHERE org_id=$1 AND session_id=$2 AND created_by_user_id=$3 AND status='pending'", &[&org_id,&session_id,&user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    }
    if lost_ownership(&current, effective.as_ref()) {
        pg_keep_session_owner(tx, org_id, session_id, user_id, context).await?;
    }
    Ok(true)
}

/// Every member of a session with their current standing. The caller holds
/// the session row lock.
async fn pg_members_with_standing(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, session_id: &str,
) -> Result<Vec<(SessionMembership, Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess>)>, StoreError> {
    let rows = tx.query(&format!("SELECT {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.org_id=$1 AND m.session_id=$2 ORDER BY m.user_id"), &[&org_id, &session_id])
        .await.map_err(|e| StoreError::Database(e.to_string()))?;
    rows.iter().map(|row| Ok((member_from_row(row)?, standing_from_row(row)?))).collect()
}

async fn pg_keep_session_owner(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, session_id: &str, departed_user_id: &str,
    context: &AuthorizationContext,
) -> Result<(), StoreError> {
    let workspace_id: String = tx.query_one("SELECT workspace_id FROM chat_sessions WHERE org_id=$1 AND id=$2", &[&org_id, &session_id])
        .await.map_err(|e| StoreError::Database(e.to_string()))?.get(0);
    let plan = owner_plan(&pg_members_with_standing(tx, org_id, session_id).await?);
    if let OwnerPlan::Heir { user_id, .. } = &plan {
        tx.execute("UPDATE chat_session_memberships SET role='owner',approver=true,updated_at=$4 WHERE org_id=$1 AND session_id=$2 AND user_id=$3", &[&org_id, &session_id, user_id, &context.now])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id, &session_id, &context.now])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
    }
    if let Some(event) = owner_plan_audit(org_id, &workspace_id, session_id, departed_user_id, &plan, context) {
        crate::store::insert_authorization_audit(tx, &event).await?;
    }
    Ok(())
}

pub(crate) async fn pg_revoke_member_work(
    tx: &tokio_postgres::Transaction<'_>,
    org_id: &str,
    session_id: &str,
    user_id: &str,
    member: Option<&SessionMembership>,
    now: i64,
) -> Result<(), StoreError> {
    crate::session_files::pg_revoke_member_files(tx, org_id, session_id, user_id, member, now).await?;
    if !can_act(member, SessionAction::StartRun) {
        tx.execute("UPDATE chat_run_leases SET status='failed',updated_at=$4 WHERE org_id=$1 AND session_id=$2 AND holder_user_id=$3 AND status IN ('active','paused')", &[&org_id, &session_id, &user_id, &now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    }
    if !can_act(member, SessionAction::Post) {
        tx.execute("UPDATE chat_run_queue SET status='cancelled' WHERE org_id=$1 AND session_id=$2 AND requested_by_user_id=$3 AND status='queued'", &[&org_id, &session_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    }
    Ok(())
}

#[async_trait]
impl ChatStore for InMemoryChatStore {
    async fn admit_live_frame(
        &self,
        input: RunWrite<'_>,
        message_id: &str,
        tool_detail_revision: u64,
    ) -> Result<(), StoreError> {
        let tables = self.tables.read();
        Self::admit_run_write(&tables, &input, LIVE_REQUIREMENTS)?;
        let session = tables
            .chat
            .sessions
            .get(input.session_id)
            .ok_or(StoreError::NotFound)?;
        check_tool_detail(session, Some(tool_detail_revision))?;
        let events = tables
            .chat
            .events
            .get(input.session_id)
            .ok_or(StoreError::NotFound)?;
        if events.iter().any(|e| {
            e.kind == "message.redacted"
                && e.payload["targetMessageId"].as_str() == Some(message_id)
        }) {
            return Err(conflict(serde_json::json!({"reason":"message_redacted"})));
        }
        Ok(())
    }

    async fn admit_session_contract(&self, org: &str, session: &str) -> Result<(), StoreError> {
        admission::memory_chat(&self.tables.read(), org, session, FeatureKey::SharedChat, Requirement::ContractOnly)
    }
    async fn admit_session_write(&self, org: &str, session: &str) -> Result<(), StoreError> {
        admission::memory_chat(&self.tables.read(), org, session, FeatureKey::SharedChat, Requirement::Write)
    }
    async fn effective_member(
        &self, org_id: &str, session_id: &str, user_id: &str,
    ) -> Result<Option<SessionMembership>, StoreError> {
        Ok(memory_member(&self.tables.read(), org_id, session_id, user_id))
    }

    async fn create_session(&self, input: NewSharedSession) -> Result<SharedSession, StoreError> {
        let mut tables = self.tables.write();
        admission::memory(&tables, FeatureKey::SharedChat, &input.org_id, &input.workspace_id, admission::COLLAB_PROTOCOL_VERSION as i32, Requirement::New)?;
        let made = tables.chat.operations.iter().find_map(|(id, operations)| {
            let session = tables.chat.sessions.get(id).filter(|session| session.org_id == input.org_id)?;
            (operations.created == input.operation_id).then_some(session)
        });
        if let Some(existing) = made {
            return replay_session(existing.clone(), &input);
        }
        let session = SharedSession {
            tool_detail: crate::chat::ToolDetail::Summary,
            tool_detail_revision: 0,
            reply_mode: crate::chat::RoomReplyMode::MentionOnly,
            room_instructions: String::new(),
            room_settings_revision: 0,
            contract_version: crate::admission::COLLAB_PROTOCOL_VERSION as i32,
            id: input.id,
            org_id: input.org_id.clone(),
            workspace_id: input.workspace_id,
            title: input.title,
            status: input.status,
            isolation_scope: input.isolation_scope,
            created_by_user_id: input.created_by_user_id.clone(),
            created_at: input.now,
            updated_at: input.now,
            revision: 1,
            policy_revision: 1,
        };
        let owner = SessionMembership {
            session_id: session.id.clone(),
            user_id: input.created_by_user_id,
            role: SessionRole::Owner,
            approver: true,
            guest: false,
            display_name: None,
            created_at: input.now,
            updated_at: input.now,
        };
        let operations = SessionOperations { created: input.operation_id.clone(), last: input.operation_id };
        tables.chat.operations.insert(session.id.clone(), operations);
        tables
            .chat.memberships
            .insert((session.id.clone(), owner.user_id.clone()), owner);
        tables.chat.sessions.insert(session.id.clone(), session.clone());
        Ok(session)
    }

    async fn list_sessions(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Vec<SharedSession>, StoreError> {
        let tables = self.tables.read();
        let mut sessions: Vec<_> = tables
            .chat.sessions
            .values()
            .filter(|session| session.org_id == org_id)
            .filter(|session| workspace_id.is_none_or(|id| session.workspace_id == id))
            .filter(|session| memory_member(&tables, org_id, &session.id, user_id).is_some())
            .cloned()
            .collect();
        sessions.sort_by_key(|session| std::cmp::Reverse(session.updated_at));
        Ok(sessions)
    }

    async fn session_last_sequences(
        &self,
        org_id: &str,
        session_ids: &[String],
    ) -> Result<std::collections::HashMap<String, i64>, StoreError> {
        let tables = self.tables.read();
        Ok(session_ids
            .iter()
            .filter(|id| {
                tables
                    .chat.sessions
                    .get(id.as_str())
                    .is_some_and(|session| session.org_id == org_id)
            })
            .map(|id| {
                let last = tables
                    .chat.events
                    .get(id.as_str())
                    .and_then(|events| events.last())
                    .map_or(0, |event| event.sequence);
                (id.clone(), last)
            })
            .collect())
    }

    async fn patch_session(
        &self,
        org_id: &str,
        session_id: &str,
        title: Option<&str>,
        status: Option<SessionStatus>,
        tool_detail: Option<(ToolDetail, &str)>,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, if status == Some(SessionStatus::Deleting) { Requirement::ContractOnly } else if status == Some(SessionStatus::Active) && tables.chat.sessions.get(session_id).is_some_and(|s| s.status == SessionStatus::Importing) { Requirement::New } else { Requirement::Write })?;
        if let Some((_, actor)) = tool_detail {
            require_tool_detail_manager(
                memory_member(&tables, org_id, session_id, actor).as_ref(),
            )?;
        }
        let retried = tables.chat.operations.get(session_id).is_some_and(|operations| operations.last == operation_id);
        let session = tables
            .chat.sessions
            .get_mut(session_id)
            .filter(|session| session.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        if retried {
            return Ok(session.clone());
        }
        if session.revision != base_revision {
            return Err(conflict(session.clone()));
        }
        if let Some(title) = title {
            session.title = title.to_owned();
        }
        if let Some(status) = status {
            session.status = status;
        }
        if let Some((detail, _)) = tool_detail {
            if session.tool_detail != detail {
                session.tool_detail = detail;
                session.tool_detail_revision += 1;
            } else if title.is_none() && status.is_none() {
                return Ok(session.clone());
            }
        }
        session.revision += 1;
        session.policy_revision += 1;
        session.updated_at = now;
        let updated = session.clone();
        if let Some(operations) = tables.chat.operations.get_mut(session_id) {
            operations.last = operation_id.to_owned();
        }
        Ok(updated)
    }

    async fn patch_room_settings(
        &self,
        org_id: &str,
        session_id: &str,
        reply_mode: Option<RoomReplyMode>,
        instructions: Option<&str>,
        actor: &str,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::Write)?;
        require_room_settings_manager(memory_member(&tables, org_id, session_id, actor).as_ref())?;
        let retried = tables.chat.operations.get(session_id).is_some_and(|operations| operations.last == operation_id);
        let session = tables
            .chat.sessions
            .get_mut(session_id)
            .filter(|session| session.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        if retried {
            return Ok(session.clone());
        }
        if session.revision != base_revision {
            return Err(conflict(session.clone()));
        }
        if room_settings_unchanged(session, reply_mode, instructions) {
            return Ok(session.clone());
        }
        if let Some(mode) = reply_mode {
            session.reply_mode = mode;
        }
        if let Some(text) = instructions {
            session.room_instructions = text.to_owned();
        }
        session.room_settings_revision += 1;
        session.revision += 1;
        session.updated_at = now;
        let updated = session.clone();
        if let Some(operations) = tables.chat.operations.get_mut(session_id) {
            operations.last = operation_id.to_owned();
        }
        Ok(updated)
    }

    async fn delete_session_data(&self, org_id: &str, session_id: &str) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly)?;
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id || session.status != SessionStatus::Deleting)
        {
            return Err(StoreError::NotFound);
        }
        memory_drop_session(&mut tables, session_id, i64::MIN);
        Ok(())
    }

    async fn visible_session(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
    ) -> Result<Option<(SharedSession, SessionMembership)>, StoreError> {
        let tables = self.tables.read();
        let Some(session) = tables
            .chat.sessions
            .get(session_id)
            .filter(|session| session.org_id == org_id)
            .cloned()
        else {
            return Ok(None);
        };
        Ok(memory_member(&tables, org_id, session_id, user_id).map(|member| (session, member)))
    }

    async fn admin_session(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<SharedSession, StoreError> {
        self.tables
            .read()
            .chat.sessions
            .get(session_id)
            .filter(|session| session.org_id == org_id)
            .cloned()
            .ok_or(StoreError::NotFound)
    }

    async fn list_members(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionMembership>, StoreError> {
        let tables = self.tables.read();
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id)
        {
            return Err(StoreError::NotFound);
        }
        let mut members: Vec<_> = tables
            .chat.memberships
            .iter()
            .filter(|((session, _), _)| session == session_id)
            .filter_map(|(_, member)| memory_member(&tables, org_id, session_id, &member.user_id))
            .collect();
        members.sort_by(|left, right| left.user_id.cmp(&right.user_id));
        Ok(members)
    }

    async fn put_member(
        &self,
        org_id: &str,
        session_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: SessionRole,
        approver: bool,
        guest: bool,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError> {
        let mut tables = self.tables.write();
        tables
            .chat.sessions
            .get(session_id)
            .filter(|session| session.org_id == org_id && session.workspace_id == workspace_id)
            .ok_or(StoreError::NotFound)?;
        let existing = tables
            .chat.memberships
            .get(&(session_id.to_owned(), user_id.to_owned()));
        let member = SessionMembership {
            session_id: session_id.to_owned(),
            user_id: user_id.to_owned(),
            role,
            approver,
            guest,
            display_name: existing.and_then(|member| member.display_name.clone()),
            created_at: existing.map_or(now, |member| member.created_at),
            updated_at: now,
        };
        memory_write_member(&mut tables, org_id, member, actor_user_id, now)
    }

    async fn change_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        change: MemberChange,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError> {
        let mut tables = self.tables.write();
        if tables.chat.sessions.get(session_id).is_none_or(|session| session.org_id != org_id) {
            return Err(StoreError::NotFound);
        }
        let actor = memory_member(&tables, org_id, session_id, actor_user_id);
        let current = memory_member(&tables, org_id, session_id, user_id);
        let member = changed_member(actor.as_ref(), current, change, now)?;
        memory_write_member(&mut tables, org_id, member, actor_user_id, now)
    }

    async fn remove_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly)?;
        tables
            .chat.sessions
            .get(session_id)
            .filter(|session| session.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        let key = (session_id.to_owned(), user_id.to_owned());
        let removed = tables
            .chat.memberships
            .get(&key)
            .cloned();
        let actor = memory_member(&tables, org_id, session_id, actor_user_id);
        authorize_member_removal(actor.as_ref(), actor_user_id, user_id, removed.as_ref().map(|m| m.role))?;
        let removed = removed.ok_or(StoreError::NotFound)?;
        if removed.role == SessionRole::Owner
            && tables
                .chat.memberships
                .values()
                .filter(|member| {
                    member.session_id == session_id && member.role == SessionRole::Owner
                })
                .count()
                == 1
        {
            return Err(conflict(serde_json::json!({ "reason": "last_owner" })));
        }
        tables.chat.memberships.remove(&key);
        let session = tables
            .chat.sessions
            .get_mut(session_id)
            .filter(|session| session.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        session.policy_revision += 1;
        session.updated_at = now;
        revoke_member_work(&mut tables, org_id, session_id, user_id, now);
        Ok(())
    }

    async fn create_invite(
        &self,
        input: NewChatSessionInvite,
    ) -> Result<ChatSessionInvite, StoreError> {
        if matches!(input.role, SessionRole::Owner)
            || (input.guest && (matches!(input.role, SessionRole::Maintainer) || input.approver))
        {
            return Err(StoreError::Policy("invalid_invite_capabilities".into()));
        }
        let mut tables = self.tables.write();
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;
        let actor = memory_member(&tables, &input.org_id, &input.session_id, &input.created_by_user_id);
        authorize_member_change(actor.as_ref(), None, input.role)?;
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::New)?;
        if let Some(target) = input.target_user_id.as_deref() {
            if tables.member_paused(&input.org_id, target)
                || !grant_role_allowed(memory_standing(&tables, &input.org_id, &input.workspace_id, target), input.role, input.guest) {
                return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
            }
        }
        let invite = ChatSessionInvite {
            id: input.id.clone(),
            session_id: input.session_id,
            role: input.role,
            approver: input.approver,
            guest: input.guest,
            target_user_id: input.target_user_id,
            status: "pending".into(),
            created_by_user_id: input.created_by_user_id,
            accepted_by_user_id: None,
            accepted_at: None,
            expires_at: input.expires_at,
            created_at: input.now,
        };
        tables
            .chat.invites
            .insert(input.id, (invite.clone(), input.org_id, input.token_hash));
        Ok(invite)
    }

    async fn list_invites(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatSessionInvite>, StoreError> {
        let mut tables = self.tables.write();
        let mut invites = Vec::new();
        for (invite, stored_org, _) in tables.chat.invites.values_mut() {
            if stored_org == org_id && invite.session_id == session_id {
                if invite.status == "pending" && invite.expires_at <= now {
                    invite.status = "expired".into();
                }
                invites.push(invite.clone());
            }
        }
        invites.sort_by_key(|invite| std::cmp::Reverse(invite.created_at));
        Ok(invites)
    }

    async fn accept_invite(
        &self,
        org_id: &str,
        token_hash: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
        let mut tables = self.tables.write();
        let invite_id = tables
            .chat.invites
            .iter()
            .find(|(_, (_, stored_org, stored_hash))| {
                stored_org == org_id && stored_hash == token_hash
            })
            .map(|(id, _)| id.clone())
            .ok_or(StoreError::InvitationUnavailable)?;
        accept_stored_invite(&mut tables, &invite_id, user_id, now)
    }

    async fn accept_targeted_invite(
        &self,
        org_id: &str,
        invite_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
        let mut tables = self.tables.write();
        let named = tables
            .chat.invites
            .get(invite_id)
            .is_some_and(|(invite, stored_org, _)| {
                stored_org == org_id && invite.target_user_id.as_deref() == Some(user_id)
            });
        if !named {
            return Err(StoreError::InvitationUnavailable);
        }
        accept_stored_invite(&mut tables, invite_id, user_id, now)
    }

    async fn revoke_invite(
        &self,
        org_id: &str,
        session_id: &str,
        invite_id: &str,
    ) -> Result<ChatSessionInvite, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly)?;
        let (invite, _, _) = tables
            .chat.invites
            .get_mut(invite_id)
            .filter(|(invite, stored_org, _)| {
                stored_org == org_id && invite.session_id == session_id
            })
            .ok_or(StoreError::NotFound)?;
        if invite.status != "pending" {
            return Err(StoreError::InvitationUnavailable);
        }
        invite.status = "revoked".into();
        Ok(invite.clone())
    }

    async fn append_person_events(&self, inputs: Vec<PersonEvent>) -> Result<Vec<SessionEvent>, StoreError> {
        let Some(first) = inputs.first().map(|input| &input.event) else { return Ok(Vec::new()) };
        let mut tables = self.tables.write();
        for PersonEvent { event, .. } in &inputs {
            admission::memory_chat(&tables, &event.org_id, &event.session_id, event_feature(event), event_requirement(event))?;
        }
        let status = tables
            .chat.sessions
            .get(&first.session_id)
            .filter(|session| {
                session.org_id == first.org_id && session.workspace_id == first.workspace_id
            })
            .ok_or(StoreError::NotFound)?
            .status;
        let wanted: Vec<&NewSessionEvent> = inputs.iter().map(|input| &input.event).collect();
        let stored = tables.chat.events.entry(first.session_id.clone()).or_default();
        let next = stored.last().map_or(1, |event| event.sequence + 1);
        let (events, new) = plan_append(stored, &wanted, next)?;
        require_importing(status, &inputs, &new)?;
        let named = attachments_to_bind(&inputs, &new);
        let pending = memory_bindable_attachments(&tables, first, &named)?;
        let objects: Vec<String> = pending.iter().map(|(_, object)| object.clone()).collect();
        if !crate::object_layer::memory::reference(&mut tables, &first.org_id, &objects, first.now) {
            let id = pending.first().map_or("", |(id, _)| id.as_str());
            return Err(attachment_refusal("attachment_upload_incomplete", id));
        }
        let stored = tables.chat.events.entry(first.session_id.clone()).or_default();
        stored.extend(new.iter().map(|&at| events[at].clone()));
        for (attachment_id, event_id) in named {
            if !pending.iter().any(|(id, _)| *id == attachment_id) {
                continue;
            }
            if let Some((attachment, _)) = tables.chat.attachments.get_mut(&attachment_id) {
                attachment.status = "available".into();
                attachment.event_id = Some(event_id);
                attachment.updated_at = first.now;
            }
        }
        Ok(events)
    }

    async fn append_session_run_event(
        &self,
        input: NewSessionEvent,
        run_id: &str,
        token_hash: &str,
    ) -> Result<SessionEvent, StoreError> {
        let mut tables = self.tables.write();
        Self::admit_run_write(
            &tables,
            &RunWrite::event(&input, run_id, token_hash),
            &run_requirements(&input),
        )?;
        if matches!(input.kind.as_str(), "message.created" | "message.corrected") {
            let session = tables
                .chat
                .sessions
                .get(&input.session_id)
                .ok_or(StoreError::NotFound)?;
            check_tool_detail(session, input.tool_detail_revision)?;
        }
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;
        let stored = tables.chat.events.entry(input.session_id.clone()).or_default();
        let next = stored.last().map_or(1, |event| event.sequence + 1);
        let (mut events, new) = plan_append(stored, &[&input], next)?;
        stored.extend(new.iter().map(|&at| events[at].clone()));
        events.pop().ok_or(StoreError::NotFound)
    }

    async fn list_session_events(
        &self,
        org_id: &str,
        session_id: &str,
        after_sequence: i64,
        limit: i64,
    ) -> Result<Vec<SessionEvent>, StoreError> {
        let tables = self.tables.read();
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id)
        {
            return Err(StoreError::NotFound);
        }
        Ok(tables
            .chat.events
            .get(session_id)
            .into_iter()
            .flatten()
            .filter(|event| event.sequence > after_sequence)
            .take(limit.max(1) as usize)
            .cloned()
            .collect())
    }

    async fn find_redactions(
        &self,
        org_id: &str,
        session_id: &str,
        targets: Option<&[String]>,
    ) -> Result<Vec<String>, StoreError> {
        let tables = self.tables.read();
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id)
        {
            return Err(StoreError::NotFound);
        }
        Ok(tables
            .chat.events
            .get(session_id)
            .into_iter()
            .flatten()
            .filter(|event| event.kind == "message.redacted")
            .filter_map(|event| {
                event
                    .payload
                    .get("targetMessageId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
            })
            .filter(|id| targets.is_none_or(|ids| ids.contains(id)))
            .collect())
    }

    async fn message_events(
        &self,
        org_id: &str,
        session_id: &str,
        message_ids: &[String],
    ) -> Result<Vec<SessionEvent>, StoreError> {
        let tables = self.tables.read();
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id)
        {
            return Err(StoreError::NotFound);
        }
        let wanted: HashSet<&str> = message_ids.iter().map(String::as_str).collect();
        Ok(tables
            .chat.events
            .get(session_id)
            .into_iter()
            .flatten()
            .filter(|event| created_message(&event.kind, &event.payload).is_some_and(|id| wanted.contains(id)))
            .cloned()
            .collect())
    }

    async fn acquire_run_lease(&self, input: NewChatRunLease) -> Result<ChatRunLease, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New)?;
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;
        if !can_act(
            memory_member(&tables, &input.org_id, &input.session_id, &input.holder_user_id).as_ref(),
            SessionAction::StartRun,
        ) {
            return Err(StoreError::NotFound);
        }
        if let Some((lease, _, token, _)) =
            tables.chat.leases.values().find(|(lease, org, _, operation)| {
                org == &input.org_id
                    && lease.session_id == input.session_id
                    && operation == &input.operation_id
            })
        {
            if token != &input.token_hash
                || lease.run_id != input.run_id
                || lease.holder_user_id != input.holder_user_id
                || lease.holder_device_id != input.holder_device_id
            {
                return Err(StoreError::NotFound);
            }
            return Ok(lease.clone());
        }
        if let Some((lease, _, _, _)) = tables.chat.leases.values_mut().find(|(lease, _, _, _)| {
            lease.session_id == input.session_id
                && matches!(lease.status.as_str(), "active" | "paused")
        }) {
            if lease.heartbeat_expires_at > input.now {
                return Err(conflict(lease.clone()));
            }
            lease.status = "expired".into();
            lease.updated_at = input.now;
        }
        let lease = ChatRunLease {
            id: input.id.clone(),
            session_id: input.session_id,
            queue_item_id: None,
            run_id: input.run_id,
            holder_user_id: input.holder_user_id,
            holder_device_id: input.holder_device_id,
            status: "active".into(),
            token_expires_at: input.token_expires_at,
            heartbeat_expires_at: input.heartbeat_expires_at,
            created_at: input.now,
            updated_at: input.now,
        };
        tables.chat.leases.insert(
            input.id,
            (
                lease.clone(),
                input.org_id,
                input.token_hash,
                input.operation_id,
            ),
        );
        Ok(lease)
    }

    async fn claim_run_queue(
        &self,
        input: NewChatRunLease,
        item_id: &str,
        takeover: bool,
    ) -> Result<(ChatRunLease, ChatRunQueueItem), StoreError> {
        let mut tables = self.tables.write();
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;
        if !can_act(
            memory_member(&tables, &input.org_id, &input.session_id, &input.holder_user_id).as_ref(),
            SessionAction::StartRun,
        ) {
            return Err(StoreError::Policy(
                "queue executor cannot start runs".into(),
            ));
        }
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New)?;
        let item = tables
            .chat.queue
            .get(item_id)
            .filter(|(item, org, _)| org == &input.org_id && item.session_id == input.session_id)
            .map(|(item, _, _)| item.clone())
            .ok_or(StoreError::NotFound)?;
        if !can_act(
            memory_member(&tables, &input.org_id, &input.session_id, &item.requested_by_user_id).as_ref(),
            SessionAction::Post,
        ) {
            if item.status == "queued" {
                tables
                    .chat.queue
                    .get_mut(item_id)
                    .ok_or(StoreError::NotFound)?
                    .0
                    .status = "cancelled".into();
            }
            return Err(StoreError::Policy("queue requester cannot post".into()));
        }
        if let Some((lease, _, token, _)) = tables.chat.leases.values().find(|(lease, org, _, op)| {
            org == &input.org_id
                && lease.session_id == input.session_id
                && op == &input.operation_id
        }) {
            if token != &input.token_hash
                || lease.run_id != input.run_id
                || lease.holder_user_id != input.holder_user_id
                || lease.holder_device_id != input.holder_device_id
            {
                return Err(StoreError::NotFound);
            }
            if lease.queue_item_id.as_deref() != Some(item_id) {
                return Err(conflict(
                    serde_json::json!({"reason":"queue_claim_conflict"}),
                ));
            }
            return Ok((lease.clone(), item));
        }
        // Older rows may predate revocation cleanup. Drop them before finding
        // the FIFO head so a revoked requester cannot stall eligible work.
        let invalid: Vec<_> = tables
            .chat.queue
            .iter()
            .filter(|(_, (item, org, _))| {
                org == &input.org_id
                    && item.session_id == input.session_id
                    && item.status == "queued"
                    && !can_act(
                        memory_member(&tables, &input.org_id, &input.session_id, &item.requested_by_user_id).as_ref(),
                        SessionAction::Post,
                    )
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in invalid {
            tables
                .chat.queue
                .get_mut(&id)
                .ok_or(StoreError::NotFound)?
                .0
                .status = "cancelled".into();
        }
        let first = tables
            .chat.queue
            .values()
            .filter(|(item, org, _)| {
                org == &input.org_id
                    && item.session_id == input.session_id
                    && item.status == "queued"
            })
            .min_by_key(|(item, _, _)| item.position);
        if first.is_none_or(|(first, _, _)| first.id != item_id) {
            return Err(StoreError::Conflict(
                serde_json::json!({"reason":"not_queue_head"}),
            ));
        }
        if let Some((lease, _, _, _)) = tables.chat.leases.values().find(|(lease, org, _, _)| {
            org == &input.org_id
                && lease.session_id == input.session_id
                && matches!(lease.status.as_str(), "active" | "paused")
                && lease.heartbeat_expires_at > input.now
        }) {
            return Err(conflict(lease.clone()));
        }
        if let Some((last, _, _, _)) = tables
            .chat.leases
            .values()
            .filter(|(lease, org, _, _)| {
                org == &input.org_id && lease.session_id == input.session_id
            })
            .max_by_key(|(lease, _, _, _)| lease.created_at)
        {
            if matches!(last.status.as_str(), "active" | "paused")
                && last.heartbeat_expires_at > input.now
            {
                return Err(conflict(last.clone()));
            }
            if !takeover
                && (last.status != "released"
                    || last.holder_user_id != input.holder_user_id
                    || last.holder_device_id != input.holder_device_id)
            {
                return Err(StoreError::Conflict(
                    serde_json::json!({"reason":"takeover_required"}),
                ));
            }
        }
        for (lease, org, _, _) in tables.chat.leases.values_mut() {
            if org == &input.org_id
                && lease.session_id == input.session_id
                && matches!(lease.status.as_str(), "active" | "paused")
            {
                lease.status = "expired".into();
                lease.updated_at = input.now;
            }
        }
        let lease = ChatRunLease {
            id: input.id.clone(),
            session_id: input.session_id,
            queue_item_id: Some(item_id.to_owned()),
            run_id: input.run_id,
            holder_user_id: input.holder_user_id,
            holder_device_id: input.holder_device_id,
            status: "active".into(),
            token_expires_at: input.token_expires_at,
            heartbeat_expires_at: input.heartbeat_expires_at,
            created_at: input.now,
            updated_at: input.now,
        };
        tables.chat.leases.insert(
            input.id,
            (
                lease.clone(),
                input.org_id,
                input.token_hash,
                input.operation_id,
            ),
        );
        let item = &mut tables.chat.queue.get_mut(item_id).ok_or(StoreError::NotFound)?.0;
        item.status = "claimed".into();
        Ok((lease, item.clone()))
    }

    async fn heartbeat_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        heartbeat_expires_at: i64,
        now: i64,
    ) -> Result<ChatRunLease, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::Write)?;
        let allowed = can_act(memory_member(&tables, org_id, session_id, holder_user_id).as_ref(), SessionAction::StartRun);
        let (lease, stored_org, stored_token, _) = tables
            .chat.leases
            .get_mut(lease_id)
            .ok_or(StoreError::NotFound)?;
        if stored_org != org_id
            || lease.session_id != session_id
            || lease.holder_user_id != holder_user_id
            || lease.holder_device_id != holder_device_id
            || stored_token != token_hash
        {
            return Err(StoreError::NotFound);
        }
        if !allowed {
            if matches!(lease.status.as_str(), "active" | "paused") {
                lease.status = "failed".into();
                lease.updated_at = now;
            }
            return Err(StoreError::NotFound);
        }
        if lease.status != "active" || lease.token_expires_at <= now || lease.heartbeat_expires_at <= now {
            return Err(StoreError::NotFound);
        }
        lease.token_expires_at = heartbeat_expires_at;
        lease.heartbeat_expires_at = heartbeat_expires_at;
        lease.updated_at = now;
        Ok(lease.clone())
    }

    async fn release_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        now: i64,
        status: &str,
    ) -> Result<ChatRunLease, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::ContractOnly)?;
        let allowed = can_act(memory_member(&tables, org_id, session_id, holder_user_id).as_ref(), SessionAction::StartRun);
        let (lease, stored_org, stored_token, _) = tables
            .chat.leases
            .get_mut(lease_id)
            .ok_or(StoreError::NotFound)?;
        if stored_org != org_id
            || lease.session_id != session_id
            || lease.holder_user_id != holder_user_id
            || lease.holder_device_id != holder_device_id
            || stored_token != token_hash
        {
            return Err(StoreError::NotFound);
        }
        if !allowed {
            if matches!(lease.status.as_str(), "active" | "paused") {
                lease.status = "failed".into();
                lease.updated_at = now;
            }
            return Err(StoreError::NotFound);
        }
        if !matches!(lease.status.as_str(), "active" | "paused") && lease.status != status {
            return Err(StoreError::NotFound);
        }
        lease.status = status.to_owned();
        lease.updated_at = now;
        Ok(lease.clone())
    }

    async fn active_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Option<ChatRunLease>, StoreError> {
        let mut tables = self.tables.write();
        let Some((lease, stored_org, _, _)) =
            tables.chat.leases.values_mut().find(|(lease, org, _, _)| {
                org == org_id
                    && lease.session_id == session_id
                    && matches!(lease.status.as_str(), "active" | "paused")
            })
        else {
            return Ok(None);
        };
        if stored_org != org_id {
            return Ok(None);
        }
        if lease.heartbeat_expires_at <= now {
            lease.status = "expired".into();
            lease.updated_at = now;
            return Ok(None);
        }
        Ok(Some(lease.clone()))
    }

    async fn validate_run_token(
        &self,
        org_id: &str,
        session_id: &str,
        run_id: &str,
        token_hash: &str,
        now: i64,
    ) -> Result<ChatRunLease, StoreError> {
        let tables = self.tables.read();
        tables
            .chat.leases
            .values()
            .find(|(lease, stored_org, stored_token, _)| {
                stored_org == org_id
                    && stored_token == token_hash
                    && lease.session_id == session_id
                    && lease.run_id == run_id
                    && lease.status == "active"
                    && lease.token_expires_at > now
                    && lease.heartbeat_expires_at > now
            })
            .filter(|(lease, _, _, _)| can_act(memory_member(&tables, org_id, session_id, &lease.holder_user_id).as_ref(), SessionAction::StartRun))
            .map(|(lease, _, _, _)| lease.clone())
            .ok_or(StoreError::NotFound)
    }

    async fn enqueue_run_input(
        &self,
        mut input: NewChatRunQueueItem,
    ) -> Result<ChatRunQueueItem, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New)?;
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;

        if let Some((item, _, _)) = tables.chat.queue.values().find(|(item, stored_org, operation)| {
            stored_org == &input.org_id
                && item.session_id == input.session_id
                && operation == &input.operation_id
        }) {
            return replay_queue(item.clone(), &input);
        }
        if !can_act(memory_member(&tables, &input.org_id, &input.session_id, &input.requested_by_user_id).as_ref(), SessionAction::Post) {
            return Err(StoreError::NotFound);
        }
        let boundary = tables
            .chat.events
            .get(&input.session_id)
            .and_then(|events| events.last())
            .map_or(0, |event| event.sequence);
        if let Some(payload) = input.payload.as_object_mut() {
            payload.insert("contextSequence".into(), serde_json::json!(boundary));
        }
        let position = tables
            .chat.queue
            .values()
            .filter(|(item, org, _)| org == &input.org_id && item.session_id == input.session_id)
            .map(|(item, _, _)| item.position)
            .max()
            .unwrap_or(0)
            + 1;
        let item = ChatRunQueueItem {
            id: input.id.clone(),
            session_id: input.session_id,
            requested_by_user_id: input.requested_by_user_id,
            payload: input.payload,
            status: "queued".into(),
            position,
            created_at: input.now,
        };
        tables
            .chat.queue
            .insert(input.id, (item.clone(), input.org_id, input.operation_id));
        Ok(item)
    }

    async fn list_run_queue(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatRunQueueItem>, StoreError> {
        let mut items: Vec<_> = self
            .tables
            .read()
            .chat.queue
            .values()
            .filter(|(item, stored_org, _)| {
                stored_org == org_id && item.session_id == session_id && item.status == "queued"
            })
            .map(|(item, _, _)| item.clone())
            .collect();
        items.sort_by_key(|item| item.position);
        Ok(items)
    }

    async fn cancel_run_queue_item(
        &self,
        org_id: &str,
        session_id: &str,
        item_id: &str,
        actor_user_id: &str,
        elevated: bool,
    ) -> Result<ChatRunQueueItem, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::ContractOnly)?;
        let (item, stored_org, _) = tables.chat.queue.get_mut(item_id).ok_or(StoreError::NotFound)?;
        if stored_org != org_id
            || item.session_id != session_id
            || item.status != "queued"
            || (!elevated && item.requested_by_user_id != actor_user_id)
        {
            return Err(StoreError::NotFound);
        }
        item.status = "cancelled".into();
        Ok(item.clone())
    }

    async fn create_break_glass_grant(
        &self,
        input: NewBreakGlassGrant,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::ContractOnly)?;
        if let Some((grant, _, _)) = tables
            .chat.break_glass
            .values()
            .find(|(_, org, operation)| org == &input.org_id && operation == &input.operation_id)
        {
            return Ok(grant.clone());
        }
        if !tables
            .chat.sessions
            .get(&input.session_id)
            .is_some_and(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
        {
            return Err(StoreError::NotFound);
        }
        let grant = BreakGlassGrant {
            id: input.id.clone(),
            org_id: input.org_id.clone(),
            session_id: input.session_id,
            granted_to_user_id: input.granted_to_user_id,
            reason: input.reason,
            expires_at: input.expires_at,
            revoked_at: None,
            created_at: input.created_at,
        };
        tables
            .chat.break_glass
            .insert(input.id, (grant.clone(), input.org_id, input.operation_id));
        tables.authorization_audit.push(audit);
        Ok(grant)
    }

    async fn revoke_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        now: i64,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError> {
        let mut tables = self.tables.write();
        let (grant, _, _) = tables
            .chat.break_glass
            .get_mut(grant_id)
            .filter(|(grant, stored_org, _)| stored_org == org_id && grant.session_id == session_id)
            .ok_or(StoreError::NotFound)?;
        if grant.revoked_at.is_some() || grant.expires_at <= now {
            return Ok(grant.clone());
        }
        grant.revoked_at = Some(now);
        let revoked = grant.clone();
        tables.authorization_audit.push(audit);
        Ok(revoked)
    }

    async fn list_break_glass_grants(&self, org_id: &str, session_id: &str) -> Result<Vec<BreakGlassGrant>, StoreError> {
        let tables = self.tables.read();
        let mut grants: Vec<_> = tables
            .chat.break_glass
            .values()
            .filter(|(grant, stored_org, _)| stored_org == org_id && grant.session_id == session_id)
            .map(|(grant, _, _)| grant.clone())
            .collect();
        grants.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
        grants.truncate(BREAK_GLASS_LIST_CAP);
        Ok(grants)
    }

    async fn ownerless_sessions_in(
        &self, org_id: &str, workspace_id: Option<&str>,
    ) -> Result<Vec<OwnerlessSession>, StoreError> {
        let tables = self.tables.read();
        let mut ownerless: Vec<_> = tables.chat.sessions.values()
            .filter(|session| session.org_id == org_id && session.status != SessionStatus::Deleting)
            .filter(|session| workspace_id.is_none_or(|id| session.workspace_id == id))
            .filter_map(|session| {
                let members = memory_members_with_standing(&tables, org_id, session);
                (owner_plan(&members) != OwnerPlan::Owned).then(|| OwnerlessSession::of(session, members.len()))
            })
            .collect();
        sort_ownerless(&mut ownerless);
        Ok(ownerless)
    }

    async fn owned_session_counts(&self, org_id: &str, user_ids: &[String]) -> Result<HashMap<String, usize>, StoreError> {
        let tables = self.tables.read();
        let mut counts: HashMap<String, usize> = HashMap::new();
        for ((session_id, user_id), member) in &tables.chat.memberships {
            let live = tables.chat.sessions.get(session_id)
                .is_some_and(|session| session.org_id == org_id && session.status != SessionStatus::Deleting);
            if live && member.role == SessionRole::Owner && user_ids.contains(user_id) {
                *counts.entry(user_id.clone()).or_default() += 1;
            }
        }
        Ok(counts)
    }

    async fn reclaim_session_ownership(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        now: i64,
        audit: AuthorizationAuditEvent,
    ) -> Result<SessionMembership, StoreError> {
        let mut tables = self.tables.write();
        let session = tables.chat.sessions.get(session_id)
            .filter(|session| session.org_id == org_id && session.status != SessionStatus::Deleting)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::Write)?;
        if owner_plan(&memory_members_with_standing(&tables, org_id, &session)) == OwnerPlan::Owned {
            return Err(StoreError::Refused("session_has_owner"));
        }
        if !grant_role_allowed(memory_standing(&tables, org_id, &session.workspace_id, user_id), SessionRole::Owner, false) {
            return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
        }
        let key = (session_id.to_owned(), user_id.to_owned());
        let existing = tables.chat.memberships.get(&key).cloned();
        let member = SessionMembership {
            session_id: session_id.to_owned(),
            user_id: user_id.to_owned(),
            role: SessionRole::Owner,
            approver: true,
            guest: false,
            display_name: existing.as_ref().and_then(|member| member.display_name.clone()),
            created_at: existing.as_ref().map_or(now, |member| member.created_at),
            updated_at: now,
        };
        tables.chat.memberships.insert(key, member.clone());
        if let Some(session) = tables.chat.sessions.get_mut(session_id) {
            session.policy_revision += 1;
            session.updated_at = now;
        }
        tables.authorization_audit.push(audit);
        Ok(member)
    }

    async fn valid_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<BreakGlassGrant, StoreError> {
        self.tables
            .read()
            .chat.break_glass
            .get(grant_id)
            .filter(|(grant, stored_org, _)| {
                stored_org == org_id
                    && grant.session_id == session_id
                    && grant.granted_to_user_id == user_id
                    && grant.revoked_at.is_none()
                    && grant.expires_at > now
            })
            .map(|(grant, _, _)| grant.clone())
            .ok_or(StoreError::InvitationUnavailable)
    }

    async fn create_approval(
        &self,
        input: NewChatApprovalRequest,
    ) -> Result<ChatApprovalRequest, StoreError> {
        if !matches!(input.risk.as_str(), "ordinary" | "high") {
            return Err(StoreError::Policy("invalid_approval_risk".into()));
        }
        let mut tables = self.tables.write();
        if !can_act(memory_member(&tables, &input.org_id, &input.session_id, &input.requested_by_user_id).as_ref(), SessionAction::StartRun) {
            return Err(StoreError::NotFound);
        }
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::Write)?;
        if let Some((approval, _, _)) = tables
            .chat.approvals
            .values()
            .find(|(_, org, op)| org == &input.org_id && op == &input.operation_id)
        {
            return Ok(approval.clone());
        }
        let holds_run = tables.chat.leases.values().any(|(lease, org, _, _)| {
            org == &input.org_id
                && lease.session_id == input.session_id
                && lease.run_id == input.run_id
                && lease.holder_user_id == input.requested_by_user_id
                && lease.status == "active"
                && lease.heartbeat_expires_at > input.now
        });
        if !holds_run {
            return Err(StoreError::Policy("active_run_lease_required".into()));
        }
        let approval = ChatApprovalRequest {
            id: input.id.clone(),
            session_id: input.session_id,
            run_id: input.run_id,
            action: input.action,
            risk: input.risk,
            requested_by_user_id: input.requested_by_user_id,
            status: "pending".into(),
            resolved_by_user_id: None,
            resolved_at: None,
            expires_at: input.expires_at,
            created_at: input.now,
            revision: 1,
        };
        tables.chat.approvals.insert(
            input.id,
            (approval.clone(), input.org_id, input.operation_id),
        );
        Ok(approval)
    }

    async fn list_approvals(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatApprovalRequest>, StoreError> {
        let mut tables = self.tables.write();
        let mut approvals = Vec::new();
        for (approval, stored_org, _) in tables.chat.approvals.values_mut() {
            if stored_org == org_id && approval.session_id == session_id {
                if approval.status == "pending" && approval.expires_at <= now {
                    approval.status = "expired".into();
                    approval.revision += 1;
                }
                approvals.push(approval.clone());
            }
        }
        approvals.sort_by_key(|approval| std::cmp::Reverse(approval.created_at));
        Ok(approvals)
    }

    async fn get_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
    ) -> Result<ChatApprovalRequest, StoreError> {
        self.tables
            .read()
            .chat.approvals
            .get(approval_id)
            .filter(|(approval, stored_org, _)| {
                stored_org == org_id && approval.session_id == session_id
            })
            .map(|(approval, _, _)| approval.clone())
            .ok_or(StoreError::NotFound)
    }

    async fn resolve_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
        resolver_user_id: &str,
        status: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<ChatApprovalRequest, StoreError> {
        if !matches!(status, "approved" | "denied") {
            return Err(StoreError::Policy("invalid_approval_resolution".into()));
        }
        let mut tables = self.tables.write();
        let risk = &tables.chat.approvals.get(approval_id).ok_or(StoreError::NotFound)?.0.risk;
        let action = if risk == "high" { SessionAction::ApproveHighRisk } else { SessionAction::ApproveOrdinary };
        if !can_act(memory_member(&tables, org_id, session_id, resolver_user_id).as_ref(), action) {
            return Err(StoreError::NotFound);
        }
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChatExecution, if status == "denied" { Requirement::ContractOnly } else if risk == "high" { Requirement::New } else { Requirement::Write })?;
        let (approval, _, _) = tables
            .chat.approvals
            .get_mut(approval_id)
            .filter(|(approval, stored_org, _)| {
                stored_org == org_id && approval.session_id == session_id
            })
            .ok_or(StoreError::NotFound)?;
        if approval.status == "pending" && approval.expires_at <= now {
            approval.status = "expired".into();
            approval.revision += 1;
            return Err(StoreError::InvitationUnavailable);
        }
        if approval.status != "pending" || approval.revision != base_revision {
            return Err(conflict(approval.clone()));
        }
        approval.status = status.into();
        approval.resolved_by_user_id = Some(resolver_user_id.into());
        approval.resolved_at = Some(now);
        approval.revision += 1;
        Ok(approval.clone())
    }

    async fn create_attachment(
        &self,
        input: NewChatAttachment,
    ) -> Result<ChatAttachment, StoreError> {
        if input.byte_length < 0 {
            return Err(StoreError::Policy("attachment_size_invalid".into()));
        }
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::Write)?;
        tables
            .chat.sessions
            .get(&input.session_id)
            .filter(|session| {
                session.org_id == input.org_id && session.workspace_id == input.workspace_id
            })
            .ok_or(StoreError::NotFound)?;
        let attachment = ChatAttachment {
            id: input.id.clone(),
            session_id: input.session_id,
            event_id: None,
            object_key: input.object_key,
            object_id: None,
            file_name: input.file_name,
            media_type: input.media_type,
            byte_length: input.byte_length,
            sha256: input.sha256,
            status: "pending".into(),
            created_by_user_id: input.created_by_user_id,
            created_at: input.now,
            updated_at: input.now,
        };
        tables
            .chat.attachments
            .insert(input.id, (attachment.clone(), input.org_id));
        Ok(attachment)
    }

    async fn get_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<ChatAttachment, StoreError> {
        self.tables
            .read()
            .chat.attachments
            .get(attachment_id)
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id
            })
            .map(|(attachment, _)| attachment.clone())
            .ok_or(StoreError::NotFound)
    }

    async fn list_session_attachments(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatAttachment>, StoreError> {
        Ok(self
            .tables
            .read()
            .chat.attachments
            .values()
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id
            })
            .map(|(attachment, _)| attachment.clone())
            .collect())
    }

    async fn commit_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        event_id: Option<&str>,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::Write)?;
        let current = tables
            .chat.attachments
            .get(attachment_id)
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id
            })
            .map(|(attachment, _)| attachment.clone())
            .ok_or(StoreError::NotFound)?;
        if current.status == "available" && current.event_id.as_deref() == event_id {
            return Ok(current);
        }
        if !matches!(current.status.as_str(), "pending" | "unavailable") {
            return Err(conflict(current));
        }
        if let Some(event_id) = event_id {
            let names_it = tables
                .chat.events
                .get(session_id)
                .and_then(|events| events.iter().find(|event| event.id == event_id))
                .is_some_and(|event| shared_attachment_ids(&event.payload).iter().any(|id| id == attachment_id));
            if !names_it {
                return Err(attachment_refusal("attachment_not_referenced", attachment_id));
            }
        }
        let object = current
            .object_id
            .clone()
            .ok_or_else(|| attachment_refusal("attachment_upload_incomplete", attachment_id))?;
        if !crate::object_layer::memory::reference(&mut tables, org_id, std::slice::from_ref(&object), now) {
            return Err(attachment_refusal("attachment_upload_incomplete", attachment_id));
        }
        let (attachment, _) = tables
            .chat.attachments
            .get_mut(attachment_id)
            .ok_or(StoreError::NotFound)?;
        attachment.status = "available".into();
        attachment.event_id = event_id.map(str::to_owned);
        attachment.updated_at = now;
        Ok(attachment.clone())
    }

    async fn attach_object(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        object_id: &str,
        storage_key: &str,
        now: i64,
    ) -> Result<AttachedObject, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::Write)?;
        let current = tables
            .chat.attachments
            .get(attachment_id)
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id
            })
            .map(|(attachment, _)| attachment.clone())
            .ok_or(StoreError::NotFound)?;
        let mut replaced_key = None;
        match current.status.as_str() {
            "pending" | "unavailable" => {
                match current.object_id.as_deref() {
                    Some(previous) if previous != object_id => {
                        let stored = tables
                            .objects
                            .objects
                            .get(previous)
                            .is_some_and(|object| object.status == crate::object_layer::ObjectStatus::Stored);
                        if stored {
                            replaced_key = crate::object_layer::memory::delete_object(&mut tables, previous, now)
                                .map(|object| object.storage_key);
                        }
                    }
                    Some(_) => {}
                    None if current.object_key != storage_key => {
                        // Bytes a binary before the object layer may have
                        // written under the old key.
                        crate::object_layer::memory::queue_reclaim(&mut tables.objects, &current.object_key, None, now);
                        replaced_key = Some(current.object_key.clone());
                    }
                    None => {}
                }
                let (attachment, _) = tables.chat.attachments.get_mut(attachment_id).ok_or(StoreError::NotFound)?;
                attachment.object_id = Some(object_id.to_owned());
                attachment.object_key = storage_key.to_owned();
                attachment.updated_at = now;
                Ok(AttachedObject { attachment: attachment.clone(), replaced_key })
            }
            "available" if current.object_id.is_none() && current.object_key == storage_key => {
                let (attachment, _) = tables.chat.attachments.get_mut(attachment_id).ok_or(StoreError::NotFound)?;
                attachment.object_id = Some(object_id.to_owned());
                Ok(AttachedObject { attachment: attachment.clone(), replaced_key })
            }
            _ => Err(conflict(current)),
        }
    }

    async fn mark_attachment_unavailable(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut tables = self.tables.write();
        let (attachment, _) = tables
            .chat.attachments
            .get_mut(attachment_id)
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id
            })
            .ok_or(StoreError::NotFound)?;
        if !matches!(attachment.status.as_str(), "pending" | "unavailable") {
            return Err(conflict(attachment.clone()));
        }
        attachment.status = "unavailable".into();
        attachment.updated_at = now;
        Ok(attachment.clone())
    }

    async fn attachment_reference_event(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<Option<SessionEvent>, StoreError> {
        let tables = self.tables.read();
        if tables
            .chat.sessions
            .get(session_id)
            .is_none_or(|session| session.org_id != org_id)
        {
            return Ok(None);
        }
        Ok(tables.chat.events.get(session_id).and_then(|events| {
            events
                .iter()
                .filter(|event| matches!(event.kind.as_str(), "message.created" | "message.corrected"))
                .find(|event| shared_attachment_ids(&event.payload).iter().any(|id| id == attachment_id))
                .cloned()
        }))
    }

    async fn delete_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut tables = self.tables.write();
        admission::memory_chat(&tables, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly)?;
        let current = tables
            .chat.attachments
            .get(attachment_id)
            .filter(|(attachment, stored_org)| {
                stored_org == org_id && attachment.session_id == session_id && attachment.status != "deleted"
            })
            .map(|(attachment, _)| attachment.clone())
            .ok_or(StoreError::NotFound)?;
        match current.object_id.as_deref() {
            Some(object) => {
                crate::object_layer::memory::delete_object(&mut tables, object, now);
            }
            None => crate::object_layer::memory::queue_reclaim(&mut tables.objects, &current.object_key, None, now),
        }
        let (attachment, _) = tables.chat.attachments.get_mut(attachment_id).ok_or(StoreError::NotFound)?;
        attachment.status = "deleted".into();
        attachment.object_id = None;
        attachment.updated_at = now;
        Ok(attachment.clone())
    }
}

/// Bind the attachments a person's messages name, each to the event named with
/// it, inside the append's transaction (audit F06). See
/// [`ChatStore::append_person_events`].
async fn pg_bind_attachments(
    tx: &tokio_postgres::Transaction<'_>,
    input: &NewSessionEvent,
    named: &[(String, String)],
) -> Result<(), StoreError> {
    let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
    let ids: Vec<&str> = named.iter().map(|(id, _)| id.as_str()).collect();
    // The objects first, then the attachments: the reaper locks in that order.
    tx.query(
        "SELECT o.id FROM objects o JOIN chat_attachments a ON a.object_id = o.id \
         WHERE a.org_id=$1 AND a.session_id=$2 AND a.id = ANY($3) FOR UPDATE OF o",
        &[&input.org_id, &input.session_id, &ids],
    )
    .await
    .map_err(db)?;
    let rows = tx
        .query(
            "SELECT id, status, object_id, created_by_user_id FROM chat_attachments \
             WHERE org_id=$1 AND session_id=$2 AND id = ANY($3) FOR UPDATE",
            &[&input.org_id, &input.session_id, &ids],
        )
        .await
        .map_err(db)?;
    let found: HashMap<String, (String, Option<String>, String)> = rows
        .iter()
        .map(|row| (row.get(0), (row.get(1), row.get(2), row.get(3))))
        .collect();
    let (mut pending, mut events): (Vec<(String, String)>, Vec<&str>) = (Vec::new(), Vec::new());
    for (id, event) in named {
        let (status, object, creator) = found
            .get(id)
            .ok_or_else(|| attachment_refusal("attachment_unknown", id))?;
        match status.as_str() {
            "available" => {}
            "pending" => {
                if creator != &input.actor_id {
                    return Err(attachment_refusal("attachment_not_owned", id));
                }
                let object = object
                    .clone()
                    .ok_or_else(|| attachment_refusal("attachment_upload_incomplete", id))?;
                pending.push((id.clone(), object));
                events.push(event);
            }
            _ => return Err(attachment_refusal("attachment_unavailable", id)),
        }
    }
    if pending.is_empty() {
        return Ok(());
    }
    let objects: Vec<String> = pending.iter().map(|(_, object)| object.clone()).collect();
    let stored: Vec<String> = tx
        .query(
            "UPDATE objects SET status='referenced', updated_at=$3 \
             WHERE org_id=$1 AND id = ANY($2) AND status='stored' RETURNING id",
            &[&input.org_id, &objects, &input.now],
        )
        .await
        .map_err(db)?
        .iter()
        .map(|row| row.get(0))
        .collect();
    if let Some((id, _)) = pending.iter().find(|(_, object)| !stored.contains(object)) {
        return Err(attachment_refusal("attachment_upload_incomplete", id));
    }
    let attachments: Vec<String> = pending.into_iter().map(|(id, _)| id).collect();
    tx.execute(
        "UPDATE chat_attachments a SET status='available', event_id=n.event_id, updated_at=$4 \
         FROM unnest($2::text[], $3::text[]) AS n(id, event_id) WHERE a.org_id=$1 AND a.id=n.id",
        &[&input.org_id, &attachments, &events, &input.now],
    )
    .await
    .map_err(db)?;
    Ok(())
}

/// Store `inputs` of one session in order, its row being locked: the event each
/// is answered with, and the places of the new ones.
async fn pg_append_events(
    tx: &tokio_postgres::Transaction<'_>,
    inputs: &[&NewSessionEvent],
) -> Result<(Vec<SessionEvent>, Vec<usize>), StoreError> {
    let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
    let Some(first) = inputs.first() else { return Ok((Vec::new(), Vec::new())) };
    let operations: Vec<&str> = inputs.iter().map(|input| input.operation_id.as_str()).collect();
    let created: Vec<&str> = inputs.iter().filter_map(|input| created_message(&input.kind, &input.payload)).collect();
    let corrected: Vec<&str> =
        inputs.iter().filter_map(|input| corrected_message(&input.kind, &input.payload)).collect();
    let mut stored: Vec<SessionEvent> = Vec::new();
    for (names, which) in [
        (operations, "operation_id = ANY($3)"),
        (created, "kind='message.created' AND payload->>'messageId' = ANY($3)"),
        (corrected, "kind='message.redacted' AND payload->>'targetMessageId' = ANY($3)"),
    ] {
        if names.is_empty() {
            continue;
        }
        let rows = tx
            .query(
                &format!("SELECT {EVENT_COLUMNS} FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND {which} ORDER BY sequence"),
                &[&first.org_id, &first.session_id, &names],
            )
            .await
            .map_err(db)?;
        stored.extend(rows.iter().map(event_from_row));
    }
    let (mut events, new) = plan_append(&stored, inputs, 0)?;
    if new.is_empty() {
        return Ok((events, new));
    }
    let count = new.len() as i64;
    let first_sequence: i64 = tx
        .query_opt(
            "UPDATE chat_sessions SET next_sequence=next_sequence+$5, updated_at=$3 \
             WHERE org_id=$1 AND id=$2 AND workspace_id=$4 RETURNING next_sequence-$5",
            &[&first.org_id, &first.session_id, &first.now, &first.workspace_id, &count],
        )
        .await
        .map_err(db)?
        .ok_or(StoreError::NotFound)?
        .get(0);
    let column = |of: fn(&NewSessionEvent) -> &str| -> Vec<&str> { new.iter().map(|&at| of(inputs[at])).collect() };
    let sequences: Vec<i64> = (first_sequence..first_sequence + count).collect();
    let labels: Vec<Option<&str>> = new.iter().map(|&at| inputs[at].actor_label.as_deref()).collect();
    let payloads: Vec<&serde_json::Value> = new.iter().map(|&at| &inputs[at].payload).collect();
    let rows = tx
        .query(
            &format!(
                "INSERT INTO chat_session_events \
                 (id,org_id,workspace_id,session_id,sequence,kind,actor_kind,actor_id,actor_label,payload,created_at,operation_id) \
                 SELECT n.id, $1::text, $2::text, $3::text, n.sequence, n.kind, n.actor_kind, n.actor_id, n.actor_label, \
                        n.payload, $4::bigint, n.operation_id \
                 FROM unnest($5::text[], $6::bigint[], $7::text[], $8::text[], $9::text[], $10::text[], $11::jsonb[], $12::text[]) \
                   AS n(id, sequence, kind, actor_kind, actor_id, actor_label, payload, operation_id) \
                 RETURNING {EVENT_COLUMNS}"
            ),
            &[
                &first.org_id,
                &first.workspace_id,
                &first.session_id,
                &first.now,
                &column(|input| &input.id),
                &sequences,
                &column(|input| &input.kind),
                &column(|input| &input.actor_kind),
                &column(|input| &input.actor_id),
                &labels,
                &payloads,
                &column(|input| &input.operation_id),
            ],
        )
        .await
        .map_err(db)?;
    // Answered as they are stored, an operation given twice both times.
    let written: HashMap<String, SessionEvent> =
        rows.iter().map(event_from_row).map(|event| (event.id.clone(), event)).collect();
    for event in &mut events {
        if let Some(written) = written.get(&event.id) {
            event.clone_from(written);
        }
    }
    Ok((events, new))
}

fn session_from_row(row: &Row) -> Result<SharedSession, StoreError> {
    Ok(SharedSession {
        tool_detail: match row.get::<_, String>("tool_detail").as_str() {
            "summary" => ToolDetail::Summary,
            "full" => ToolDetail::Full,
            other => return Err(StoreError::Corrupt(format!("unknown tool detail {other}"))),
        },
        tool_detail_revision: row.get("tool_detail_revision"),
        reply_mode: {
            let mode: String = row.get("reply_mode");
            RoomReplyMode::parse(&mode)
                .ok_or_else(|| StoreError::Corrupt(format!("unknown reply mode {mode}")))?
        },
        room_instructions: row.get("room_instructions"),
        room_settings_revision: row.get("room_settings_revision"),
        contract_version: row.get("contract_version"),
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        title: row.get("title"),
        status: match row.get::<_, String>("status").as_str() {
            "importing" => SessionStatus::Importing,
            "active" => SessionStatus::Active,
            "archived" => SessionStatus::Archived,
            "deleting" => SessionStatus::Deleting,
            other => {
                return Err(StoreError::Corrupt(format!(
                    "unknown chat session status {other}"
                )))
            }
        },
        isolation_scope: {
            let scope: String = row.get("isolation_scope");
            SessionIsolationScope::parse(&scope)
                .ok_or_else(|| StoreError::Corrupt(format!("unknown session isolation scope {scope}")))?
        },
        created_by_user_id: row.get("created_by_user_id"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        revision: row.get("revision"),
        policy_revision: row.get("policy_revision"),
    })
}

pub(crate) fn member_from_row(row: &Row) -> Result<SessionMembership, StoreError> {
    let role_text: String = row.get("role");
    Ok(SessionMembership {
        session_id: row.get("session_id"),
        user_id: row.get("user_id"),
        role: SessionRole::parse(&role_text)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown session role {role_text}")))?,
        approver: row.get("approver"),
        guest: row.get("guest"),
        display_name: row.try_get("display_name").ok(),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn event_from_row(row: &Row) -> SessionEvent {
    SessionEvent {
        id: row.get("id"),
        session_id: row.get("session_id"),
        sequence: row.get("sequence"),
        kind: row.get("kind"),
        actor_kind: row.get("actor_kind"),
        actor_id: row.get("actor_id"),
        actor_label: row.get("actor_label"),
        payload: row.get("payload"),
        created_at: row.get("created_at"),
        operation_id: row.get("operation_id"),
    }
}

fn lease_from_row(row: &Row) -> ChatRunLease {
    ChatRunLease {
        id: row.get("id"),
        session_id: row.get("session_id"),
        queue_item_id: row.get("queue_item_id"),
        run_id: row.get("run_id"),
        holder_user_id: row.get("holder_user_id"),
        holder_device_id: row.get("holder_device_id"),
        status: row.get("status"),
        token_expires_at: row.get("token_expires_at"),
        heartbeat_expires_at: row.get("heartbeat_expires_at"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn qualified_session_columns() -> String {
    SESSION_COLUMNS
        .split(',')
        .map(|column| format!("s.{}", column.trim()))
        .collect::<Vec<_>>()
        .join(", ")
}

const SESSION_COLUMNS: &str = "id, org_id, workspace_id, title, status, isolation_scope, created_by_user_id, created_at, updated_at, revision, policy_revision, contract_version, tool_detail, tool_detail_revision, reply_mode, room_instructions, room_settings_revision";
pub(crate) const MEMBER_JOINS: &str = "FROM chat_session_memberships m JOIN chat_sessions s ON s.org_id=m.org_id AND s.id=m.session_id LEFT JOIN users u ON u.id=m.user_id LEFT JOIN org_memberships om ON om.org_id=s.org_id AND om.user_id=m.user_id AND om.paused_at IS NULL LEFT JOIN unpaused_workspace_memberships wm ON wm.org_id=s.org_id AND wm.workspace_id=s.workspace_id AND wm.user_id=m.user_id AND (wm.expires_at IS NULL OR wm.expires_at > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)";

/// A stored owner of `s` whose role survives `cap_session_member`: a session
/// guest keeps it, an org owner or admin traverses, and a live workspace seat
/// above viewer has the Owner ceiling.
const OWNED_SQL: &str = "SELECT 1 FROM chat_session_memberships o WHERE o.org_id=s.org_id AND o.session_id=s.id AND o.role='owner' AND (o.guest OR EXISTS (SELECT 1 FROM org_memberships om WHERE om.org_id=s.org_id AND om.user_id=o.user_id AND om.paused_at IS NULL AND om.role IN ('owner','admin')) OR EXISTS (SELECT 1 FROM unpaused_workspace_memberships wm WHERE wm.org_id=s.org_id AND wm.workspace_id=s.workspace_id AND wm.user_id=o.user_id AND wm.role IN ('maintainer','member') AND (wm.expires_at IS NULL OR wm.expires_at > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)))";

pub(crate) fn effective_member_from_row(row: &Row) -> Result<Option<SessionMembership>, StoreError> {
    Ok(crate::chat::cap_session_member(member_from_row(row)?, standing_from_row(row)?))
}

/// The holder's current workspace standing from a `MEMBER_JOINS` row.
pub(crate) fn standing_from_row(row: &Row) -> Result<Option<cognia_tenant_auth::membership::EffectiveWorkspaceAccess>, StoreError> {
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    let org = row.get::<_, Option<String>>("org_role").map(|s| OrgRole::parse(&s).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()?;
    let workspace = row.get::<_, Option<String>>("workspace_role").map(|s| WorkspaceRole::parse(&s).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()?;
    Ok(cognia_tenant_auth::membership::resolve_workspace_access(org, workspace))
}

pub(crate) const MEMBER_COLUMNS: &str = "m.session_id, m.user_id, m.role, m.approver, m.guest, u.display_name, m.created_at, m.updated_at";
const EVENT_COLUMNS: &str = "id, session_id, sequence, kind, actor_kind, actor_id, actor_label, payload, created_at, operation_id";
const LEASE_COLUMNS: &str = "id, session_id, queue_item_id, run_id, holder_user_id, holder_device_id, status, token_expires_at, heartbeat_expires_at, created_at, updated_at";
const INVITE_COLUMNS: &str = "id, session_id, role, approver, guest, target_user_id, status, created_by_user_id, accepted_by_user_id, accepted_at, expires_at, created_at";
const APPROVAL_COLUMNS: &str = "id, session_id, run_id, action, risk, requested_by_user_id, status, resolved_by_user_id, resolved_at, expires_at, created_at, revision";
const ATTACHMENT_COLUMNS: &str = "id, session_id, event_id, object_key, object_id, file_name, media_type, byte_length, sha256, status, created_by_user_id, created_at, updated_at";
const QUEUE_COLUMNS: &str =
    "id, session_id, requested_by_user_id, payload, status, position, created_at";
const BREAK_GLASS_COLUMNS: &str =
    "id, org_id, session_id, granted_to_user_id, reason, expires_at, revoked_at, created_at";

fn break_glass_from_row(row: &Row) -> BreakGlassGrant {
    BreakGlassGrant {
        id: row.get("id"),
        org_id: row.get("org_id"),
        session_id: row.get("session_id"),
        granted_to_user_id: row.get("granted_to_user_id"),
        reason: row.get("reason"),
        expires_at: row.get("expires_at"),
        revoked_at: row.get("revoked_at"),
        created_at: row.get("created_at"),
    }
}

fn invite_from_row(row: &Row) -> Result<ChatSessionInvite, StoreError> {
    Ok(ChatSessionInvite {
        id: row.get("id"),
        session_id: row.get("session_id"),
        role: SessionRole::parse(row.get::<_, String>("role").as_str())
            .ok_or_else(|| StoreError::Corrupt("invalid chat invite role".into()))?,
        approver: row.get("approver"),
        guest: row.get("guest"),
        target_user_id: row.get("target_user_id"),
        status: row.get("status"),
        created_by_user_id: row.get("created_by_user_id"),
        accepted_by_user_id: row.get("accepted_by_user_id"),
        accepted_at: row.get("accepted_at"),
        expires_at: row.get("expires_at"),
        created_at: row.get("created_at"),
    })
}

fn approval_from_row(row: &Row) -> ChatApprovalRequest {
    ChatApprovalRequest {
        id: row.get("id"),
        session_id: row.get("session_id"),
        run_id: row.get("run_id"),
        action: row.get("action"),
        risk: row.get("risk"),
        requested_by_user_id: row.get("requested_by_user_id"),
        status: row.get("status"),
        resolved_by_user_id: row.get("resolved_by_user_id"),
        resolved_at: row.get("resolved_at"),
        expires_at: row.get("expires_at"),
        created_at: row.get("created_at"),
        revision: row.get("revision"),
    }
}

fn attachment_from_row(row: &Row) -> ChatAttachment {
    ChatAttachment {
        id: row.get("id"),
        session_id: row.get("session_id"),
        event_id: row.get("event_id"),
        object_key: row.get("object_key"),
        object_id: row.get("object_id"),
        file_name: row.get("file_name"),
        media_type: row.get("media_type"),
        byte_length: row.get("byte_length"),
        sha256: row.get("sha256"),
        status: row.get("status"),
        created_by_user_id: row.get("created_by_user_id"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn queue_from_row(row: &Row) -> ChatRunQueueItem {
    ChatRunQueueItem {
        id: row.get("id"),
        session_id: row.get("session_id"),
        requested_by_user_id: row.get("requested_by_user_id"),
        payload: row.get("payload"),
        status: row.get("status"),
        position: row.get("position"),
        created_at: row.get("created_at"),
    }
}

/// How an invite being accepted is found.
#[derive(Clone, Copy)]
enum InviteKey<'a> {
    /// Whoever holds the token.
    TokenHash(&'a str),
    /// By id, only for the person the invite names.
    TargetedId(&'a str),
}

/// Hold the session's row, under which its members change: its workspace.
async fn pg_lock_session(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, session_id: &str,
) -> Result<String, StoreError> {
    let row = tx
        .query_opt(
            "SELECT workspace_id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&org_id, &session_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?
        .ok_or(StoreError::NotFound)?;
    Ok(row.get(0))
}

impl PgStore {
    /// As [`memory_write_member`], the session's row being locked.
    async fn pg_write_member(
        &self,
        tx: &tokio_postgres::Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        member: SessionMembership,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError> {
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        let member = storable_member(member)?;
        let (session_id, user_id) = (member.session_id.as_str(), member.user_id.as_str());
        let stored = tx
            .query_opt(
                "SELECT role FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND user_id=$3 FOR UPDATE",
                &[&org_id, &session_id, &user_id],
            )
            .await
            .map_err(db)?;
        let stored = stored.as_ref().map(|row| SessionRole::parse(&row.get::<_, String>(0)).ok_or_else(|| StoreError::Corrupt("unknown session role".into()))).transpose()?;
        let actor = pg_member(tx, org_id, session_id, actor_user_id).await?;
        authorize_member_change(actor.as_ref(), stored, member.role)?;
        self.admit_chat(tx, org_id, session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        if !keeps_grant(pg_member(tx, org_id, session_id, user_id).await?.as_ref(), &member)
            && !pg_grant_allowed(tx, org_id, session_id, user_id, member.role, member.guest).await?
        {
            return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
        }
        if stored == Some(SessionRole::Owner) && member.role != SessionRole::Owner {
            let owners: i64 = tx
                .query_one(
                    "SELECT count(*) FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND role='owner'",
                    &[&org_id, &session_id],
                )
                .await
                .map_err(db)?
                .get(0);
            if owners <= 1 {
                return Err(StoreError::Policy("last owner cannot be demoted".into()));
            }
        }
        tx.execute("INSERT INTO chat_session_memberships (org_id,workspace_id,session_id,user_id,role,approver,guest,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT (session_id,user_id) DO UPDATE SET role=EXCLUDED.role,approver=EXCLUDED.approver,guest=EXCLUDED.guest,updated_at=EXCLUDED.updated_at", &[&org_id,&workspace_id,&session_id,&user_id,&member.role.as_str(),&member.approver,&member.guest,&now]).await.map_err(db)?;
        tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id,&session_id,&now]).await.map_err(db)?;
        let effective = pg_member(tx, org_id, session_id, user_id).await?;
        pg_revoke_member_work(tx, org_id, session_id, user_id, effective.as_ref(), now).await?;
        effective.ok_or(StoreError::NotFound)
    }

    async fn admit_run_write(
        &self,
        tx: &tokio_postgres::Transaction<'_>,
        input: &RunWrite<'_>,
        requirements: &[(FeatureKey, Requirement)],
    ) -> Result<SharedSession, StoreError> {
        tx.query_opt(
            "SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&input.org_id, &input.session_id],
        )
        .await
        .map_err(|e| StoreError::Database(e.to_string()))?
        .ok_or(StoreError::NotFound)?;
        let holder: String = tx.query_opt("SELECT holder_user_id FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND run_id=$3 AND token_hash=$4 AND status='active' AND token_expires_at>$5 AND heartbeat_expires_at>$5 FOR UPDATE", &[&input.org_id,&input.session_id,&input.run_id,&input.token_hash,&input.now]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?.get(0);
        if !can_act(
            pg_member(tx, input.org_id, input.session_id, &holder)
                .await?
                .as_ref(),
            SessionAction::StartRun,
        ) {
            return Err(StoreError::NotFound);
        }
        for &(feature, requirement) in requirements {
            self.admit_chat(tx, input.org_id, input.session_id, feature, requirement)
                .await?;
        }
        let row = tx
            .query_one(
                &format!("SELECT {SESSION_COLUMNS} FROM chat_sessions WHERE org_id=$1 AND id=$2"),
                &[&input.org_id, &input.session_id],
            )
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        session_from_row(&row)
    }

    async fn accept_invite_by(
        &self,
        org_id: &str,
        key: InviteKey<'_>,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
        let (column, value) = match key {
            InviteKey::TokenHash(hash) => ("token_hash", hash),
            InviteKey::TargetedId(id) => ("id", id),
        };
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        pg_lock_invite_standing(&tx, org_id, false).await?;
        // Use the same session-first lock ordering as membership and queue
        // mutations; invitation acceptance must not race revocation.
        tx.query_opt(&format!("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=(SELECT session_id FROM chat_session_invites WHERE org_id=$1 AND {column}=$2) FOR UPDATE"), &[&org_id, &value]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::InvitationUnavailable)?;
        let row = tx.query_opt(&format!("SELECT {INVITE_COLUMNS}, workspace_id FROM chat_session_invites WHERE org_id=$1 AND {column}=$2 FOR UPDATE"), &[&org_id,&value]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::InvitationUnavailable)?;
        let current = invite_from_row(&row)?;
        if matches!(key, InviteKey::TargetedId(_))
            && current.target_user_id.as_deref() != Some(user_id)
        {
            return Err(StoreError::InvitationUnavailable);
        }
        if current.status != "pending"
            || current.expires_at <= now
            || current
                .target_user_id
                .as_ref()
                .is_some_and(|target| target != user_id)
        {
            return Err(StoreError::InvitationUnavailable);
        }
        if !can_act(pg_member(&tx, org_id, &current.session_id, &current.created_by_user_id).await?.as_ref(), SessionAction::ManageMembers) {
            return Err(StoreError::InvitationUnavailable);
        }
        let offboarded: bool = tx.query_one("SELECT EXISTS (SELECT 1 FROM authorization_audit_events WHERE org_id=$1 AND target_user_id=$2 AND action='org.member.offboarded' AND created_at >= $3)", &[&org_id, &user_id, &current.created_at]).await.map_err(|e| StoreError::Database(e.to_string()))?.get(0);
        if offboarded || crate::store::pg_member_paused(&tx, org_id, user_id).await? {
            return Err(StoreError::InvitationUnavailable);
        }
        self.admit_chat(&tx, org_id, &current.session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        let workspace_id: String = row.get("workspace_id");
        tx.execute("INSERT INTO chat_session_memberships (org_id,workspace_id,session_id,user_id,role,approver,guest,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT (session_id,user_id) DO NOTHING", &[&org_id,&workspace_id,&current.session_id,&user_id,&current.role.as_str(),&current.approver,&current.guest,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let invite_row = tx.query_one(&format!("UPDATE chat_session_invites SET status='accepted',accepted_by_user_id=$3,accepted_at=$4 WHERE org_id=$1 AND id=$2 RETURNING {INVITE_COLUMNS}"), &[&org_id,&current.id,&user_id,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id,&current.session_id,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let member_row = tx.query_one(&format!("SELECT {MEMBER_COLUMNS} FROM chat_session_memberships m LEFT JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.session_id=$2 AND m.user_id=$3"), &[&org_id,&current.session_id,&user_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok((invite_from_row(&invite_row)?, member_from_row(&member_row)?))
    }
}

#[async_trait]
impl ChatStore for PgStore {
    async fn admit_live_frame(
        &self,
        input: RunWrite<'_>,
        message_id: &str,
        tool_detail_revision: u64,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, input.org_id).await?;
        let session = self.admit_run_write(&tx, &input, LIVE_REQUIREMENTS).await?;
        check_tool_detail(&session, Some(tool_detail_revision))?;
        if tx.query_opt("SELECT id FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND kind='message.redacted' AND payload->>'targetMessageId'=$3 LIMIT 1", &[&input.org_id,&input.session_id,&message_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.is_some() {
            return Err(conflict(serde_json::json!({"reason":"message_redacted"})));
        }
        // Dropping this read-only transaction persists nothing.
        Ok(())
    }

    async fn admit_session_contract(&self, org: &str, session: &str) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.admit_chat(&tx, org, session, FeatureKey::SharedChat, Requirement::ContractOnly).await
    }
    async fn admit_session_write(&self, org: &str, session: &str) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.admit_chat(&tx, org, session, FeatureKey::SharedChat, Requirement::Write).await
    }
    async fn effective_member(
        &self, org_id: &str, session_id: &str, user_id: &str,
    ) -> Result<Option<SessionMembership>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        pg_member(&tx, org_id, session_id, user_id).await
    }

    async fn create_session(&self, input: NewSharedSession) -> Result<SharedSession, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        self.admit(&tx, FeatureKey::SharedChat, &input.org_id, &input.workspace_id, admission::COLLAB_PROTOCOL_VERSION as i32, Requirement::New).await?;
        // Of two requests with one operation the second waits here for the first.
        let made = tx.query_opt(&format!("INSERT INTO chat_sessions (id, org_id, workspace_id, title, status, isolation_scope, created_by_user_id, created_at, updated_at, created_operation_id, last_operation_id, contract_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$9,$10) ON CONFLICT (org_id, created_operation_id) DO NOTHING RETURNING {SESSION_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.title,&format!("{:?}", input.status).to_lowercase(),&input.isolation_scope.as_str(),&input.created_by_user_id,&input.now,&input.operation_id,&(admission::COLLAB_PROTOCOL_VERSION as i32)]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let Some(row) = made else {
            let row = tx.query_opt(&format!("SELECT {SESSION_COLUMNS} FROM chat_sessions WHERE org_id = $1 AND created_operation_id = $2"), &[&input.org_id, &input.operation_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
            return replay_session(session_from_row(&row)?, &input);
        };
        tx.execute("INSERT INTO chat_session_memberships (org_id, workspace_id, session_id, user_id, role, approver, guest, created_at, updated_at) VALUES ($1,$2,$3,$4,'owner',true,false,$5,$5)", &[&input.org_id,&input.workspace_id,&input.id,&input.created_by_user_id,&input.now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        session_from_row(&row)
    }

    async fn delete_session_data(&self, org_id: &str, session_id: &str) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly).await?;
        let deleted = tx
            .execute(
                "DELETE FROM chat_sessions WHERE org_id=$1 AND id=$2 AND status='deleting'",
                &[&org_id, &session_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        if deleted == 0 {
            return Err(StoreError::NotFound);
        }
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(())
    }

    async fn list_sessions(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Vec<SharedSession>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(&format!("SELECT {}, {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.user_id=$2 AND s.org_id=$1 AND ($3::text IS NULL OR s.workspace_id=$3) ORDER BY s.updated_at DESC", qualified_session_columns()), &[&org_id,&user_id,&workspace_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let mut sessions = Vec::new();
        for row in &rows {
            if effective_member_from_row(row)?.is_some() {
                sessions.push(session_from_row(row)?);
            }
        }
        Ok(sessions)
    }

    async fn session_last_sequences(
        &self,
        org_id: &str,
        session_ids: &[String],
    ) -> Result<std::collections::HashMap<String, i64>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query("SELECT id, next_sequence-1 AS last_sequence FROM chat_sessions WHERE org_id=$1 AND id=ANY($2)", &[&org_id,&session_ids]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(rows
            .iter()
            .map(|row| (row.get("id"), row.get("last_sequence")))
            .collect())
    }

    async fn patch_session(
        &self,
        org_id: &str,
        session_id: &str,
        title: Option<&str>,
        status: Option<SessionStatus>,
        tool_detail: Option<(ToolDetail, &str)>,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let existing = tx
            .query_opt(
                &format!("SELECT {SESSION_COLUMNS}, last_operation_id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE"),
                &[&org_id, &session_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, if status == Some(SessionStatus::Deleting) { Requirement::ContractOnly } else if status == Some(SessionStatus::Active) && existing.get::<_, String>("status") == "importing" { Requirement::New } else { Requirement::Write }).await?;
        if let Some((_, actor)) = tool_detail {
            require_tool_detail_manager(pg_member(&tx, org_id, session_id, actor).await?.as_ref())?;
        }
        if existing.get::<_, String>("last_operation_id") == operation_id {
            return session_from_row(&existing);
        }
        let current = session_from_row(&existing)?;
        if current.revision != base_revision {
            return Err(conflict(current));
        }
        if tool_detail.is_some_and(|(detail, _)| detail == current.tool_detail)
            && title.is_none()
            && status.is_none()
        {
            return Ok(current);
        }
        let detail_text = tool_detail.map(|(detail, _)| detail.as_str());
        let status_text = status.map(|value| format!("{value:?}").to_lowercase());
        let row = tx
            .query_one(
                &format!("UPDATE chat_sessions SET title=COALESCE($3,title),status=COALESCE($4,status),tool_detail_revision=tool_detail_revision+CASE WHEN $7::text IS NOT NULL AND tool_detail<>$7 THEN 1 ELSE 0 END,tool_detail=COALESCE($7,tool_detail),updated_at=$5,revision=revision+1,policy_revision=policy_revision+1,last_operation_id=$6 WHERE org_id=$1 AND id=$2 RETURNING {SESSION_COLUMNS}"),
                &[&org_id, &session_id, &title, &status_text, &now, &operation_id, &detail_text],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        session_from_row(&row)
    }

    async fn patch_room_settings(
        &self,
        org_id: &str,
        session_id: &str,
        reply_mode: Option<RoomReplyMode>,
        instructions: Option<&str>,
        actor: &str,
        operation_id: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<SharedSession, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let existing = tx
            .query_opt(
                &format!("SELECT {SESSION_COLUMNS}, last_operation_id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE"),
                &[&org_id, &session_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        require_room_settings_manager(pg_member(&tx, org_id, session_id, actor).await?.as_ref())?;
        if existing.get::<_, String>("last_operation_id") == operation_id {
            return session_from_row(&existing);
        }
        let current = session_from_row(&existing)?;
        if current.revision != base_revision {
            return Err(conflict(current));
        }
        if room_settings_unchanged(&current, reply_mode, instructions) {
            return Ok(current);
        }
        let mode_text = reply_mode.map(RoomReplyMode::as_str);
        let row = tx
            .query_one(
                &format!("UPDATE chat_sessions SET reply_mode=COALESCE($3,reply_mode),room_instructions=COALESCE($4,room_instructions),room_settings_revision=room_settings_revision+1,updated_at=$5,revision=revision+1,last_operation_id=$6 WHERE org_id=$1 AND id=$2 RETURNING {SESSION_COLUMNS}"),
                &[&org_id, &session_id, &mode_text, &instructions, &now, &operation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        session_from_row(&row)
    }

    async fn visible_session(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
    ) -> Result<Option<(SharedSession, SessionMembership)>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let Some(session_row) = tx
            .query_opt(
                &format!("SELECT {SESSION_COLUMNS} FROM chat_sessions WHERE org_id=$1 AND id=$2"),
                &[&org_id, &session_id],
            )
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?
        else {
            return Ok(None);
        };
        let Some(member) = pg_member(&tx, org_id, session_id, user_id).await? else { return Ok(None) };
        Ok(Some((session_from_row(&session_row)?, member)))
    }

    async fn admin_session(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<SharedSession, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {SESSION_COLUMNS} FROM chat_sessions WHERE org_id=$1 AND id=$2"),
                &[&org_id, &session_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        session_from_row(&row)
    }

    async fn list_members(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionMembership>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(&format!("SELECT {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.org_id=$1 AND m.session_id=$2 ORDER BY m.user_id"), &[&org_id,&session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        rows.iter().map(effective_member_from_row).collect::<Result<Vec<_>, _>>().map(|members| members.into_iter().flatten().collect())
    }

    async fn put_member(
        &self,
        org_id: &str,
        session_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: SessionRole,
        approver: bool,
        guest: bool,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        if pg_lock_session(&tx, org_id, session_id).await? != workspace_id {
            return Err(StoreError::NotFound);
        }
        let member = SessionMembership {
            session_id: session_id.to_owned(),
            user_id: user_id.to_owned(),
            role,
            approver,
            guest,
            display_name: None,
            created_at: now,
            updated_at: now,
        };
        let member = self.pg_write_member(&tx, org_id, workspace_id, member, actor_user_id, now).await?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(member)
    }

    async fn change_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        change: MemberChange,
        actor_user_id: &str,
        now: i64,
    ) -> Result<SessionMembership, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let workspace_id = pg_lock_session(&tx, org_id, session_id).await?;
        let actor = pg_member(&tx, org_id, session_id, actor_user_id).await?;
        let current = pg_member(&tx, org_id, session_id, user_id).await?;
        let member = changed_member(actor.as_ref(), current, change, now)?;
        let member = self.pg_write_member(&tx, org_id, &workspace_id, member, actor_user_id, now).await?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(member)
    }

    async fn remove_member(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly).await?;
        tx.query_one(
            "SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&org_id, &session_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
        let row=tx.query_opt("SELECT role FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND user_id=$3 FOR UPDATE", &[&org_id,&session_id,&user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let actor = pg_member(&tx, org_id, session_id, actor_user_id).await?;
        let existing = row.as_ref().map(|row| SessionRole::parse(&row.get::<_, String>(0)).ok_or_else(|| StoreError::Corrupt("unknown session role".into()))).transpose()?;
        authorize_member_removal(actor.as_ref(), actor_user_id, user_id, existing)?;
        let row = row.ok_or(StoreError::NotFound)?;
        if row.get::<_, String>(0) == "owner" {
            let owners:i64=tx.query_one("SELECT count(*) FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND role='owner'", &[&org_id,&session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.get(0);
            if owners <= 1 {
                return Err(conflict(serde_json::json!({"reason":"last_owner"})));
            }
        }
        tx.execute(
            "DELETE FROM chat_session_memberships WHERE org_id=$1 AND session_id=$2 AND user_id=$3",
            &[&org_id, &session_id, &user_id],
        )
        .await
        .map_err(|e| StoreError::Database(e.to_string()))?;
        tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id,&session_id,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        pg_revoke_member_work(&tx, org_id, session_id, user_id, None, now).await?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(())
    }

    async fn create_invite(
        &self,
        input: NewChatSessionInvite,
    ) -> Result<ChatSessionInvite, StoreError> {
        if matches!(input.role, SessionRole::Owner)
            || (input.guest && (matches!(input.role, SessionRole::Maintainer) || input.approver))
        {
            return Err(StoreError::Policy("invalid_invite_capabilities".into()));
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        tx.query_opt("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE", &[&input.org_id,&input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        let actor = pg_member(&tx, &input.org_id, &input.session_id, &input.created_by_user_id).await?;
        authorize_member_change(actor.as_ref(), None, input.role)?;
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::New).await?;
        if let Some(target) = input.target_user_id.as_deref() {
            if !pg_grant_allowed(&tx, &input.org_id, &input.session_id, target, input.role, input.guest).await? {
                return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
            }
        }
        let row = tx
            .query_one(
                &format!("INSERT INTO chat_session_invites (id,org_id,workspace_id,session_id,token_hash,target_user_id,role,approver,guest,status,created_by_user_id,expires_at,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$12) RETURNING {INVITE_COLUMNS}"),
                &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.token_hash,&input.target_user_id,&input.role.as_str(),&input.approver,&input.guest,&input.created_by_user_id,&input.expires_at,&input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        invite_from_row(&row)
    }

    async fn list_invites(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatSessionInvite>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute("UPDATE chat_session_invites SET status='expired' WHERE org_id=$1 AND session_id=$2 AND status='pending' AND expires_at<=$3", &[&org_id,&session_id,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let rows = tx.query(&format!("SELECT {INVITE_COLUMNS} FROM chat_session_invites WHERE org_id=$1 AND session_id=$2 ORDER BY created_at DESC"), &[&org_id,&session_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter().map(invite_from_row).collect()
    }

    async fn accept_invite(
        &self,
        org_id: &str,
        token_hash: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
        self.accept_invite_by(org_id, InviteKey::TokenHash(token_hash), user_id, now)
            .await
    }

    async fn accept_targeted_invite(
        &self,
        org_id: &str,
        invite_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<(ChatSessionInvite, SessionMembership), StoreError> {
        self.accept_invite_by(org_id, InviteKey::TargetedId(invite_id), user_id, now)
            .await
    }

    async fn revoke_invite(
        &self,
        org_id: &str,
        session_id: &str,
        invite_id: &str,
    ) -> Result<ChatSessionInvite, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly).await?;
        let row = tx.query_opt(&format!("UPDATE chat_session_invites SET status='revoked' WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status='pending' RETURNING {INVITE_COLUMNS}"), &[&org_id,&session_id,&invite_id]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::InvitationUnavailable)?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        invite_from_row(&row)
    }

    async fn append_person_events(&self, inputs: Vec<PersonEvent>) -> Result<Vec<SessionEvent>, StoreError> {
        let Some(first) = inputs.first().map(|input| &input.event) else { return Ok(Vec::new()) };
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &first.org_id).await?;
        let mut admitted = Vec::new();
        for PersonEvent { event, .. } in &inputs {
            let asked = (event_feature(event), event_requirement(event));
            if !admitted.contains(&asked) {
                self.admit_chat(&tx, &first.org_id, &first.session_id, asked.0, asked.1).await?;
                admitted.push(asked);
            }
        }
        let session = tx
            .query_opt(
                &format!("SELECT {SESSION_COLUMNS} FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE"),
                &[&first.org_id, &first.session_id],
            )
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let status = session_from_row(&session)?.status;
        let wanted: Vec<&NewSessionEvent> = inputs.iter().map(|input| &input.event).collect();
        let (events, new) = pg_append_events(&tx, &wanted).await?;
        require_importing(status, &inputs, &new)?;
        let named = attachments_to_bind(&inputs, &new);
        if !named.is_empty() {
            pg_bind_attachments(&tx, first, &named).await?;
        }
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(events)
    }

    async fn append_session_run_event(
        &self,
        input: NewSessionEvent,
        run_id: &str,
        token_hash: &str,
    ) -> Result<SessionEvent, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        let session = self
            .admit_run_write(
                &tx,
                &RunWrite::event(&input, run_id, token_hash),
                &run_requirements(&input),
            )
            .await?;
        if matches!(input.kind.as_str(), "message.created" | "message.corrected") {
            check_tool_detail(&session, input.tool_detail_revision)?;
        }
        let (mut events, _) = pg_append_events(&tx, &[&input]).await?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        events.pop().ok_or(StoreError::NotFound)
    }

    async fn list_session_events(
        &self,
        org_id: &str,
        session_id: &str,
        after_sequence: i64,
        limit: i64,
    ) -> Result<Vec<SessionEvent>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows=tx.query(&format!("SELECT {EVENT_COLUMNS} FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4"), &[&org_id,&session_id,&after_sequence,&limit.clamp(1,500)]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(rows.iter().map(event_from_row).collect())
    }

    async fn find_redactions(
        &self,
        org_id: &str,
        session_id: &str,
        targets: Option<&[String]>,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                "SELECT DISTINCT payload->>'targetMessageId' AS message_id FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND kind='message.redacted' AND payload ? 'targetMessageId' \
                 AND ($3::text[] IS NULL OR payload->>'targetMessageId' = ANY($3))",
                &[&org_id, &session_id, &targets],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows.iter().map(|row| row.get("message_id")).collect())
    }

    async fn message_events(
        &self,
        org_id: &str,
        session_id: &str,
        message_ids: &[String],
    ) -> Result<Vec<SessionEvent>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                &format!("SELECT {EVENT_COLUMNS} FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND kind='message.created' AND payload->>'messageId' = ANY($3) ORDER BY sequence"),
                &[&org_id, &session_id, &message_ids],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows.iter().map(event_from_row).collect())
    }

    async fn acquire_run_lease(&self, input: NewChatRunLease) -> Result<ChatRunLease, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New).await?;
        tx.query_opt(
            "SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&input.org_id, &input.session_id],
        )
        .await
        .map_err(|e| StoreError::Database(e.to_string()))?
        .ok_or(StoreError::NotFound)?;
        let member =
            pg_member(&tx, &input.org_id, &input.session_id, &input.holder_user_id).await?;
        if !can_act(member.as_ref(), SessionAction::StartRun) {
            return Err(StoreError::NotFound);
        }
        if let Some(row)=tx.query_opt(&format!("SELECT {LEASE_COLUMNS},token_hash FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"), &[&input.org_id,&input.session_id,&input.operation_id]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            let lease = lease_from_row(&row);
            if row.get::<_, String>("token_hash") != input.token_hash || lease.run_id != input.run_id || lease.holder_user_id != input.holder_user_id || lease.holder_device_id != input.holder_device_id { return Err(StoreError::NotFound); }
            return Ok(lease);
        }
        tx.execute("UPDATE chat_run_leases SET status='expired',updated_at=$3 WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused') AND heartbeat_expires_at<=$3", &[&input.org_id,&input.session_id,&input.now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        if let Some(row)=tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused')"), &[&input.org_id,&input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))? { return Err(conflict(lease_from_row(&row))); }
        let inserted=tx.query_opt(&format!("INSERT INTO chat_run_leases (id,org_id,workspace_id,session_id,run_id,holder_user_id,holder_device_id,status,token_hash,token_expires_at,heartbeat_expires_at,created_at,updated_at,operation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$11,$12) ON CONFLICT DO NOTHING RETURNING {LEASE_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.run_id,&input.holder_user_id,&input.holder_device_id,&input.token_hash,&input.token_expires_at,&input.heartbeat_expires_at,&input.now,&input.operation_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let row = if let Some(row) = inserted {
            row
        } else if let Some(row) = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"), &[&input.org_id,&input.session_id,&input.operation_id]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            row
        } else if let Some(row) = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused')"), &[&input.org_id,&input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            return Err(conflict(lease_from_row(&row)));
        } else {
            return Err(StoreError::Conflict(serde_json::json!({"reason":"lease_conflict"})));
        };
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(lease_from_row(&row))
    }

    async fn claim_run_queue(
        &self,
        input: NewChatRunLease,
        item_id: &str,
        takeover: bool,
    ) -> Result<(ChatRunLease, ChatRunQueueItem), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        tx.query_opt(
            "SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&input.org_id, &input.session_id],
        )
        .await
        .map_err(|e| StoreError::Database(e.to_string()))?
        .ok_or(StoreError::NotFound)?;
        let executor =
            pg_member(&tx, &input.org_id, &input.session_id, &input.holder_user_id).await?;
        if !can_act(executor.as_ref(), SessionAction::StartRun) {
            return Err(StoreError::Policy(
                "queue executor cannot start runs".into(),
            ));
        }
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New).await?;
        let item = tx.query_opt(&format!("SELECT {QUEUE_COLUMNS} FROM chat_run_queue WHERE org_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE"), &[&input.org_id,&input.session_id,&item_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        let requested = queue_from_row(&item);
        let requester = pg_member(
            &tx,
            &input.org_id,
            &input.session_id,
            &requested.requested_by_user_id,
        )
        .await?;
        if !can_act(requester.as_ref(), SessionAction::Post) {
            tx.execute("UPDATE chat_run_queue SET status='cancelled' WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status='queued'", &[&input.org_id, &input.session_id, &item_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Database(e.to_string()))?;
            return Err(StoreError::Policy("queue requester cannot post".into()));
        }
        if let Some(row) = tx.query_opt(&format!("SELECT {LEASE_COLUMNS},token_hash FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"), &[&input.org_id,&input.session_id,&input.operation_id]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            let lease = lease_from_row(&row);
            if row.get::<_, String>("token_hash") != input.token_hash || lease.run_id != input.run_id || lease.holder_user_id != input.holder_user_id || lease.holder_device_id != input.holder_device_id { return Err(StoreError::NotFound); }
            if lease.queue_item_id.as_deref() != Some(item_id) {
                return Err(conflict(serde_json::json!({"reason":"queue_claim_conflict"})));
            }
            return Ok((lease, queue_from_row(&item)));
        }
        let mut post_permissions = HashMap::from([
            (
                input.holder_user_id.clone(),
                can_act(executor.as_ref(), SessionAction::Post),
            ),
            (requested.requested_by_user_id.clone(), true),
        ]);
        let head = loop {
            let head = tx.query_opt("SELECT id, requested_by_user_id FROM chat_run_queue WHERE org_id=$1 AND session_id=$2 AND status='queued' ORDER BY position LIMIT 1", &[&input.org_id, &input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
            let Some(row) = head.as_ref() else {
                break None;
            };
            let user_id: String = row.get("requested_by_user_id");
            let allowed = if let Some(allowed) = post_permissions.get(&user_id) {
                *allowed
            } else {
                let member = pg_member(&tx, &input.org_id, &input.session_id, &user_id).await?;
                let allowed = can_act(member.as_ref(), SessionAction::Post);
                post_permissions.insert(user_id.clone(), allowed);
                allowed
            };
            if allowed {
                break head;
            }
            // Cancel all pending work from this ineligible requester at once.
            tx.execute("UPDATE chat_run_queue SET status='cancelled' WHERE org_id=$1 AND session_id=$2 AND requested_by_user_id=$3 AND status='queued'", &[&input.org_id, &input.session_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        };
        if head.is_none_or(|row| row.get::<_, String>("id") != item_id) {
            tx.commit()
                .await
                .map_err(|e| StoreError::Database(e.to_string()))?;
            return Err(StoreError::Conflict(
                serde_json::json!({"reason":"not_queue_head"}),
            ));
        }
        if let Some(row) = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused') AND heartbeat_expires_at>$3"), &[&input.org_id,&input.session_id,&input.now]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            let conflict = conflict(lease_from_row(&row));
            tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
            return Err(conflict);
        }
        if let Some(row) = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE"), &[&input.org_id,&input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))? {
            let last = lease_from_row(&row);
            if matches!(last.status.as_str(), "active" | "paused") && last.heartbeat_expires_at > input.now {
                tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
                return Err(conflict(last));
            }
            if !takeover && (last.status != "released" || last.holder_user_id != input.holder_user_id || last.holder_device_id != input.holder_device_id) {
                tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
                return Err(StoreError::Conflict(serde_json::json!({"reason":"takeover_required"})));
            }
        }
        tx.execute("UPDATE chat_run_leases SET status='expired',updated_at=$3 WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused')", &[&input.org_id,&input.session_id,&input.now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let row = tx.query_one(&format!("INSERT INTO chat_run_leases (id,org_id,workspace_id,session_id,run_id,holder_user_id,holder_device_id,status,token_hash,token_expires_at,heartbeat_expires_at,created_at,updated_at,operation_id,queue_item_id) VALUES ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$11,$12,$13) RETURNING {LEASE_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.run_id,&input.holder_user_id,&input.holder_device_id,&input.token_hash,&input.token_expires_at,&input.heartbeat_expires_at,&input.now,&input.operation_id,&item_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let item = tx.query_one(&format!("UPDATE chat_run_queue SET status='claimed' WHERE id=$1 RETURNING {QUEUE_COLUMNS}"), &[&item_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok((lease_from_row(&row), queue_from_row(&item)))
    }

    async fn heartbeat_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        heartbeat_expires_at: i64,
        now: i64,
    ) -> Result<ChatRunLease, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::Write).await?;
        tx.query_opt("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE", &[&org_id,&session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        if !can_act(pg_member(&tx, org_id, session_id, holder_user_id).await?.as_ref(), SessionAction::StartRun) {
            tx.execute("UPDATE chat_run_leases SET status='failed',updated_at=$7 WHERE org_id=$1 AND session_id=$2 AND id=$3 AND holder_user_id=$4 AND holder_device_id=$5 AND token_hash=$6 AND status IN ('active','paused')", &[&org_id,&session_id,&lease_id,&holder_user_id,&holder_device_id,&token_hash,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
            tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
            return Err(StoreError::NotFound);
        }
        let row=tx.query_opt(&format!("UPDATE chat_run_leases SET token_expires_at=$6,heartbeat_expires_at=$6,updated_at=$7 WHERE org_id=$1 AND id=$2 AND holder_user_id=$3 AND holder_device_id=$4 AND token_hash=$5 AND session_id=$8 AND status='active' AND token_expires_at>$7 AND heartbeat_expires_at>$7 RETURNING {LEASE_COLUMNS}"), &[&org_id,&lease_id,&holder_user_id,&holder_device_id,&token_hash,&heartbeat_expires_at,&now,&session_id]).await.map_err(|e|StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(lease_from_row(&row))
    }
    async fn release_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        lease_id: &str,
        holder_user_id: &str,
        holder_device_id: &str,
        token_hash: &str,
        now: i64,
        status: &str,
    ) -> Result<ChatRunLease, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::ContractOnly).await?;
        tx.query_opt("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE", &[&org_id,&session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        if !can_act(pg_member(&tx, org_id, session_id, holder_user_id).await?.as_ref(), SessionAction::StartRun) {
            tx.execute("UPDATE chat_run_leases SET status='failed',updated_at=$7 WHERE org_id=$1 AND session_id=$2 AND id=$3 AND holder_user_id=$4 AND holder_device_id=$5 AND token_hash=$6 AND status IN ('active','paused')", &[&org_id,&session_id,&lease_id,&holder_user_id,&holder_device_id,&token_hash,&now]).await.map_err(|e| StoreError::Database(e.to_string()))?;
            tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
            return Err(StoreError::NotFound);
        }
        let row=tx.query_opt(&format!("UPDATE chat_run_leases SET status=$4,updated_at=$5 WHERE org_id=$1 AND id=$2 AND holder_user_id=$3 AND session_id=$6 AND holder_device_id=$7 AND token_hash=$8 AND (status IN ('active','paused') OR status=$4) RETURNING {LEASE_COLUMNS}"), &[&org_id,&lease_id,&holder_user_id,&status,&now,&session_id,&holder_device_id,&token_hash]).await.map_err(|e|StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        tx.commit()
            .await
            .map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(lease_from_row(&row))
    }

    async fn active_run_lease(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Option<ChatRunLease>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute("UPDATE chat_run_leases SET status='expired',updated_at=$3 WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused') AND heartbeat_expires_at<=$3", &[&org_id,&session_id,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let row = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND status IN ('active','paused')"), &[&org_id,&session_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(row.map(|row| lease_from_row(&row)))
    }

    async fn validate_run_token(
        &self,
        org_id: &str,
        session_id: &str,
        run_id: &str,
        token_hash: &str,
        now: i64,
    ) -> Result<ChatRunLease, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx.query_opt(&format!("SELECT {LEASE_COLUMNS} FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND run_id=$3 AND token_hash=$4 AND status='active' AND token_expires_at>$5 AND heartbeat_expires_at>$5"), &[&org_id,&session_id,&run_id,&token_hash,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::NotFound)?;
        let holder: String = row.get("holder_user_id");
        if !can_act(pg_member(&tx, org_id, session_id, &holder).await?.as_ref(), SessionAction::StartRun) {
            return Err(StoreError::NotFound);
        }
        Ok(lease_from_row(&row))
    }

    async fn enqueue_run_input(
        &self,
        mut input: NewChatRunQueueItem,
    ) -> Result<ChatRunQueueItem, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::New).await?;
        let boundary: i64 = tx.query_opt(
            "SELECT next_sequence-1 AS context_sequence FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE",
            &[&input.org_id, &input.session_id],
        )
        .await
        .map_err(|e| StoreError::Database(e.to_string()))?
        .ok_or(StoreError::NotFound)?.get("context_sequence");

        if let Some(row) = tx.query_opt(&format!("SELECT {QUEUE_COLUMNS} FROM chat_run_queue WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"), &[&input.org_id,&input.session_id,&input.operation_id]).await.map_err(|error| StoreError::Database(error.to_string()))? {
            return replay_queue(queue_from_row(&row), &input);
        }
        if !can_act(pg_member(&tx, &input.org_id, &input.session_id, &input.requested_by_user_id).await?.as_ref(), SessionAction::Post) {
            return Err(StoreError::NotFound);
        }
        if let Some(payload) = input.payload.as_object_mut() {
            payload.insert("contextSequence".into(), serde_json::json!(boundary));
        }
        let position: i64 = tx.query_one("SELECT COALESCE(max(position),0)+1 FROM chat_run_queue WHERE org_id=$1 AND session_id=$2", &[&input.org_id,&input.session_id]).await.map_err(|error| StoreError::Database(error.to_string()))?.get(0);
        let row = tx.query_one(&format!("INSERT INTO chat_run_queue (id,org_id,workspace_id,session_id,requested_by_user_id,payload,status,position,created_at,operation_id) VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8,$9) RETURNING {QUEUE_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.requested_by_user_id,&input.payload,&position,&input.now,&input.operation_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(queue_from_row(&row))
    }

    async fn list_run_queue(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatRunQueueItem>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(&format!("SELECT {QUEUE_COLUMNS} FROM chat_run_queue WHERE org_id=$1 AND session_id=$2 AND status='queued' ORDER BY position"), &[&org_id,&session_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows.iter().map(queue_from_row).collect())
    }

    async fn cancel_run_queue_item(
        &self,
        org_id: &str,
        session_id: &str,
        item_id: &str,
        actor_user_id: &str,
        elevated: bool,
    ) -> Result<ChatRunQueueItem, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChatExecution, Requirement::ContractOnly).await?;
        let row = tx.query_opt(&format!("UPDATE chat_run_queue SET status='cancelled' WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status='queued' AND ($5 OR requested_by_user_id=$4) RETURNING {QUEUE_COLUMNS}"), &[&org_id,&session_id,&item_id,&actor_user_id,&elevated]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::NotFound)?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(queue_from_row(&row))
    }

    async fn create_break_glass_grant(
        &self,
        input: NewBreakGlassGrant,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::ContractOnly).await?;
        if let Some(row) = tx
            .query_opt(
                &format!("SELECT {BREAK_GLASS_COLUMNS} FROM break_glass_grants WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"),
                &[&input.org_id, &input.session_id, &input.operation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        {
            return Ok(break_glass_from_row(&row));
        }
        let row = tx
            .query_one(
                &format!("INSERT INTO break_glass_grants (id,org_id,workspace_id,session_id,granted_to_user_id,reason,expires_at,created_at,operation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING {BREAK_GLASS_COLUMNS}"),
                &[&input.id, &input.org_id, &input.workspace_id, &input.session_id, &input.granted_to_user_id, &input.reason, &input.expires_at, &input.created_at, &input.operation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        crate::store::insert_authorization_audit(&tx, &audit).await?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(break_glass_from_row(&row))
    }

    async fn revoke_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        now: i64,
        audit: crate::store::AuthorizationAuditEvent,
    ) -> Result<BreakGlassGrant, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {BREAK_GLASS_COLUMNS} FROM break_glass_grants WHERE org_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE"),
                &[&org_id, &session_id, &grant_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let grant = break_glass_from_row(&row);
        if grant.revoked_at.is_some() || grant.expires_at <= now {
            return Ok(grant);
        }
        let row = tx
            .query_one(
                &format!("UPDATE break_glass_grants SET revoked_at=$4 WHERE org_id=$1 AND session_id=$2 AND id=$3 RETURNING {BREAK_GLASS_COLUMNS}"),
                &[&org_id, &session_id, &grant_id, &now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        crate::store::insert_authorization_audit(&tx, &audit).await?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(break_glass_from_row(&row))
    }

    async fn list_break_glass_grants(&self, org_id: &str, session_id: &str) -> Result<Vec<BreakGlassGrant>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let cap = i64::try_from(BREAK_GLASS_LIST_CAP).unwrap_or(i64::MAX);
        Ok(tx
            .query(
                &format!("SELECT {BREAK_GLASS_COLUMNS} FROM break_glass_grants WHERE org_id=$1 AND session_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3"),
                &[&org_id, &session_id, &cap],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .iter()
            .map(break_glass_from_row)
            .collect())
    }

    async fn ownerless_sessions_in(
        &self, org_id: &str, workspace_id: Option<&str>,
    ) -> Result<Vec<OwnerlessSession>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        // Only sessions no stored owner still stands behind: `OWNED_SQL` states
        // when `owner_plan` answers Owned, and `owner_plan` still decides below.
        // Reading every session and member here made the people page grow with
        // unrelated conversations.
        let sessions = tx.query(&format!("SELECT {} FROM chat_sessions s WHERE s.org_id=$1 AND s.status<>'deleting' AND ($2::text IS NULL OR s.workspace_id=$2) AND NOT EXISTS ({OWNED_SQL})", qualified_session_columns()), &[&org_id, &workspace_id])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        if sessions.is_empty() { return Ok(Vec::new()); }
        let ids: Vec<String> = sessions.iter().map(|row| row.get("id")).collect();
        let rows = tx.query(&format!("SELECT {MEMBER_COLUMNS}, om.role AS org_role, wm.role AS workspace_role {MEMBER_JOINS} WHERE m.org_id=$1 AND m.session_id=ANY($2) ORDER BY m.session_id, m.user_id"), &[&org_id, &ids])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        let mut members: HashMap<String, Vec<_>> = HashMap::new();
        for row in &rows {
            let member = member_from_row(row)?;
            members.entry(member.session_id.clone()).or_default().push((member, standing_from_row(row)?));
        }
        let mut ownerless = Vec::new();
        for row in &sessions {
            let session = session_from_row(row)?;
            let held = members.remove(&session.id).unwrap_or_default();
            if owner_plan(&held) != OwnerPlan::Owned {
                ownerless.push(OwnerlessSession::of(&session, held.len()));
            }
        }
        sort_ownerless(&mut ownerless);
        Ok(ownerless)
    }

    async fn owned_session_counts(&self, org_id: &str, user_ids: &[String]) -> Result<HashMap<String, usize>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(
            "SELECT m.user_id, count(*) AS owned FROM chat_session_memberships m \
             JOIN chat_sessions s ON s.id = m.session_id \
             WHERE m.org_id = $1 AND m.user_id = ANY($2) AND m.role = 'owner' AND s.status <> 'deleting' \
             GROUP BY m.user_id",
            &[&org_id, &user_ids],
        ).await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(rows.iter().map(|row| (row.get::<_, String>("user_id"), usize::try_from(row.get::<_, i64>("owned")).unwrap_or(0))).collect())
    }

    async fn reclaim_session_ownership(
        &self,
        org_id: &str,
        session_id: &str,
        user_id: &str,
        now: i64,
        audit: AuthorizationAuditEvent,
    ) -> Result<SessionMembership, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let workspace_id: String = tx.query_opt("SELECT workspace_id FROM chat_sessions WHERE org_id=$1 AND id=$2 AND status<>'deleting' FOR UPDATE", &[&org_id, &session_id])
            .await.map_err(|e| StoreError::Database(e.to_string()))?
            .ok_or(StoreError::NotFound)?
            .get(0);
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        if owner_plan(&pg_members_with_standing(&tx, org_id, session_id).await?) == OwnerPlan::Owned {
            return Err(StoreError::Refused("session_has_owner"));
        }
        if !pg_grant_allowed(&tx, org_id, session_id, user_id, SessionRole::Owner, false).await? {
            return Err(StoreError::Policy("session role exceeds grant ceiling".into()));
        }
        tx.execute("INSERT INTO chat_session_memberships (org_id,workspace_id,session_id,user_id,role,approver,guest,created_at,updated_at) VALUES ($1,$2,$3,$4,'owner',true,false,$5,$5) ON CONFLICT (session_id,user_id) DO UPDATE SET role='owner',approver=true,guest=false,updated_at=EXCLUDED.updated_at", &[&org_id, &workspace_id, &session_id, &user_id, &now])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        tx.execute("UPDATE chat_sessions SET policy_revision=policy_revision+1,updated_at=$3 WHERE org_id=$1 AND id=$2", &[&org_id, &session_id, &now])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        let row = tx.query_one(&format!("SELECT {MEMBER_COLUMNS} FROM chat_session_memberships m LEFT JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.session_id=$2 AND m.user_id=$3"), &[&org_id, &session_id, &user_id])
            .await.map_err(|e| StoreError::Database(e.to_string()))?;
        let member = member_from_row(&row)?;
        crate::store::insert_authorization_audit(&tx, &audit).await?;
        tx.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(member)
    }

    async fn valid_break_glass_grant(
        &self,
        org_id: &str,
        session_id: &str,
        grant_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<BreakGlassGrant, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {BREAK_GLASS_COLUMNS} FROM break_glass_grants WHERE org_id=$1 AND session_id=$2 AND id=$3 AND granted_to_user_id=$4 AND revoked_at IS NULL AND expires_at>$5"),
                &[&org_id, &session_id, &grant_id, &user_id, &now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::InvitationUnavailable)?;
        Ok(break_glass_from_row(&row))
    }

    async fn create_approval(
        &self,
        input: NewChatApprovalRequest,
    ) -> Result<ChatApprovalRequest, StoreError> {
        if !matches!(input.risk.as_str(), "ordinary" | "high") {
            return Err(StoreError::Policy("invalid_approval_risk".into()));
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        tx.query_opt("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE", &[&input.org_id,&input.session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        if !can_act(pg_member(&tx, &input.org_id, &input.session_id, &input.requested_by_user_id).await?.as_ref(), SessionAction::StartRun) {
            return Err(StoreError::NotFound);
        }
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChatExecution, Requirement::Write).await?;
        if let Some(row) = tx.query_opt(&format!("SELECT {APPROVAL_COLUMNS} FROM chat_approval_requests WHERE org_id=$1 AND session_id=$2 AND operation_id=$3"), &[&input.org_id,&input.session_id,&input.operation_id]).await.map_err(|error| StoreError::Database(error.to_string()))? {
            return Ok(approval_from_row(&row));
        }
        let holds_run = tx.query_opt("SELECT 1 FROM chat_run_leases WHERE org_id=$1 AND session_id=$2 AND run_id=$3 AND holder_user_id=$4 AND status='active' AND heartbeat_expires_at>$5 FOR UPDATE", &[&input.org_id,&input.session_id,&input.run_id,&input.requested_by_user_id,&input.now]).await.map_err(|error| StoreError::Database(error.to_string()))?.is_some();
        if !holds_run {
            return Err(StoreError::Policy("active_run_lease_required".into()));
        }
        let row = tx.query_one(&format!("INSERT INTO chat_approval_requests (id,org_id,workspace_id,session_id,run_id,action,risk,requested_by_user_id,status,expires_at,created_at,operation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10,$11) RETURNING {APPROVAL_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.run_id,&input.action,&input.risk,&input.requested_by_user_id,&input.expires_at,&input.now,&input.operation_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(approval_from_row(&row))
    }

    async fn list_approvals(
        &self,
        org_id: &str,
        session_id: &str,
        now: i64,
    ) -> Result<Vec<ChatApprovalRequest>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute("UPDATE chat_approval_requests SET status='expired',revision=revision+1 WHERE org_id=$1 AND session_id=$2 AND status='pending' AND expires_at<=$3", &[&org_id,&session_id,&now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let rows = tx.query(&format!("SELECT {APPROVAL_COLUMNS} FROM chat_approval_requests WHERE org_id=$1 AND session_id=$2 ORDER BY created_at DESC"), &[&org_id,&session_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows.iter().map(approval_from_row).collect())
    }

    async fn get_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
    ) -> Result<ChatApprovalRequest, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx.query_opt(&format!("SELECT {APPROVAL_COLUMNS} FROM chat_approval_requests WHERE org_id=$1 AND session_id=$2 AND id=$3"), &[&org_id,&session_id,&approval_id]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::NotFound)?;
        Ok(approval_from_row(&row))
    }

    async fn resolve_approval(
        &self,
        org_id: &str,
        session_id: &str,
        approval_id: &str,
        resolver_user_id: &str,
        status: &str,
        base_revision: i64,
        now: i64,
    ) -> Result<ChatApprovalRequest, StoreError> {
        if !matches!(status, "approved" | "denied") {
            return Err(StoreError::Policy("invalid_approval_resolution".into()));
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.query_opt("SELECT id FROM chat_sessions WHERE org_id=$1 AND id=$2 FOR UPDATE", &[&org_id,&session_id]).await.map_err(|e| StoreError::Database(e.to_string()))?.ok_or(StoreError::NotFound)?;
        let current_row = tx.query_opt(&format!("SELECT {APPROVAL_COLUMNS} FROM chat_approval_requests WHERE org_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE"), &[&org_id,&session_id,&approval_id]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::NotFound)?;
        let current = approval_from_row(&current_row);
        let action = if current.risk == "high" { SessionAction::ApproveHighRisk } else { SessionAction::ApproveOrdinary };
        if !can_act(pg_member(&tx, org_id, session_id, resolver_user_id).await?.as_ref(), action) {
            return Err(StoreError::NotFound);
        }
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChatExecution, if status == "denied" { Requirement::ContractOnly } else if current.risk == "high" { Requirement::New } else { Requirement::Write }).await?;
        if current.status == "pending" && current.expires_at <= now {
            tx.execute("UPDATE chat_approval_requests SET status='expired',revision=revision+1 WHERE org_id=$1 AND id=$2", &[&org_id,&approval_id]).await.map_err(|error| StoreError::Database(error.to_string()))?;
            tx.commit()
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
            return Err(StoreError::InvitationUnavailable);
        }
        if current.status != "pending" || current.revision != base_revision {
            return Err(conflict(current));
        }
        let row = tx.query_one(&format!("UPDATE chat_approval_requests SET status=$4,resolved_by_user_id=$5,resolved_at=$6,revision=revision+1 WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status='pending' AND revision=$7 RETURNING {APPROVAL_COLUMNS}"), &[&org_id,&session_id,&approval_id,&status,&resolver_user_id,&now,&base_revision]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(approval_from_row(&row))
    }

    async fn create_attachment(
        &self,
        input: NewChatAttachment,
    ) -> Result<ChatAttachment, StoreError> {
        if input.byte_length < 0 {
            return Err(StoreError::Policy("attachment_size_invalid".into()));
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        self.admit_chat(&tx, &input.org_id, &input.session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        let row = tx.query_one(&format!("INSERT INTO chat_attachments (id,org_id,workspace_id,session_id,object_key,file_name,media_type,byte_length,sha256,status,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$11) RETURNING {ATTACHMENT_COLUMNS}"), &[&input.id,&input.org_id,&input.workspace_id,&input.session_id,&input.object_key,&input.file_name,&input.media_type,&input.byte_length,&input.sha256,&input.created_by_user_id,&input.now]).await.map_err(|error| StoreError::Database(error.to_string()))?;
        tx.commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(attachment_from_row(&row))
    }

    async fn get_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<ChatAttachment, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx.query_opt(&format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2 AND id=$3"), &[&org_id,&session_id,&attachment_id]).await.map_err(|error| StoreError::Database(error.to_string()))?.ok_or(StoreError::NotFound)?;
        Ok(attachment_from_row(&row))
    }

    async fn list_session_attachments(
        &self,
        org_id: &str,
        session_id: &str,
    ) -> Result<Vec<ChatAttachment>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                &format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2"),
                &[&org_id, &session_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows.iter().map(attachment_from_row).collect())
    }

    async fn commit_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        event_id: Option<&str>,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        // The object first, then the attachment: the reaper locks in that order.
        tx.query(
            "SELECT o.id FROM objects o JOIN chat_attachments a ON a.object_id = o.id \
             WHERE a.org_id=$1 AND a.session_id=$2 AND a.id=$3 FOR UPDATE OF o",
            &[&org_id, &session_id, &attachment_id],
        ).await.map_err(db)?;
        let current = tx.query_opt(&format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE"), &[&org_id,&session_id,&attachment_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
        let current = attachment_from_row(&current);
        if current.status == "available" && current.event_id.as_deref() == event_id {
            return Ok(current);
        }
        if !matches!(current.status.as_str(), "pending" | "unavailable") {
            return Err(conflict(current));
        }
        if let Some(event_id) = event_id {
            let payload: Option<serde_json::Value> = tx
                .query_opt(
                    "SELECT payload FROM chat_session_events WHERE org_id=$1 AND session_id=$2 AND id=$3",
                    &[&org_id, &session_id, &event_id],
                )
                .await
                .map_err(db)?
                .map(|row| row.get(0));
            if !payload.is_some_and(|payload| shared_attachment_ids(&payload).iter().any(|id| id == attachment_id)) {
                return Err(attachment_refusal("attachment_not_referenced", attachment_id));
            }
        }
        let object = current
            .object_id
            .clone()
            .ok_or_else(|| attachment_refusal("attachment_upload_incomplete", attachment_id))?;
        let referenced = tx
            .execute(
                "UPDATE objects SET status='referenced', updated_at=$3 WHERE org_id=$1 AND id=$2 AND status='stored'",
                &[&org_id, &object, &now],
            )
            .await
            .map_err(db)?;
        if referenced != 1 {
            return Err(attachment_refusal("attachment_upload_incomplete", attachment_id));
        }
        let row = tx.query_one(&format!("UPDATE chat_attachments SET status='available',event_id=$4,updated_at=$5 WHERE org_id=$1 AND session_id=$2 AND id=$3 RETURNING {ATTACHMENT_COLUMNS}"), &[&org_id,&session_id,&attachment_id,&event_id,&now]).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(attachment_from_row(&row))
    }

    async fn attach_object(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        object_id: &str,
        storage_key: &str,
        now: i64,
    ) -> Result<AttachedObject, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::Write).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        let current = tx.query_opt(&format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE"), &[&org_id,&session_id,&attachment_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
        let current = attachment_from_row(&current);
        let mut replaced_key = None;
        let row = match current.status.as_str() {
            "pending" | "unavailable" => {
                let row = tx.query_one(&format!("UPDATE chat_attachments SET object_id=$4, object_key=$5, updated_at=$6 WHERE org_id=$1 AND session_id=$2 AND id=$3 RETURNING {ATTACHMENT_COLUMNS}"), &[&org_id,&session_id,&attachment_id,&object_id,&storage_key,&now]).await.map_err(db)?;
                match current.object_id.as_deref() {
                    Some(previous) if previous != object_id => {
                        replaced_key = tx
                            .query_opt(
                                "DELETE FROM objects WHERE org_id=$1 AND id=$2 AND status='stored' RETURNING storage_key",
                                &[&org_id, &previous],
                            )
                            .await
                            .map_err(db)?
                            .map(|row| row.get(0));
                    }
                    Some(_) => {}
                    None if current.object_key != storage_key => {
                        // Bytes a binary before the object layer may have
                        // written under the old key.
                        tx.execute("SELECT object_queue_reclaim($1, NULL, $2)", &[&current.object_key, &now]).await.map_err(db)?;
                        replaced_key = Some(current.object_key.clone());
                    }
                    None => {}
                }
                row
            }
            "available" if current.object_id.is_none() && current.object_key == storage_key => {
                tx.query_one(&format!("UPDATE chat_attachments SET object_id=$4 WHERE org_id=$1 AND session_id=$2 AND id=$3 RETURNING {ATTACHMENT_COLUMNS}"), &[&org_id,&session_id,&attachment_id,&object_id]).await.map_err(db)?
            }
            _ => return Err(conflict(current)),
        };
        tx.commit().await.map_err(db)?;
        Ok(AttachedObject { attachment: attachment_from_row(&row), replaced_key })
    }

    async fn mark_attachment_unavailable(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        let row = tx.query_opt(&format!("UPDATE chat_attachments SET status='unavailable', updated_at=$4 WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status IN ('pending','unavailable') RETURNING {ATTACHMENT_COLUMNS}"), &[&org_id,&session_id,&attachment_id,&now]).await.map_err(db)?;
        let Some(row) = row else {
            let current = tx.query_opt(&format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2 AND id=$3"), &[&org_id,&session_id,&attachment_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
            return Err(conflict(attachment_from_row(&current)));
        };
        tx.commit().await.map_err(db)?;
        Ok(attachment_from_row(&row))
    }

    async fn attachment_reference_event(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
    ) -> Result<Option<SessionEvent>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let url = format!("{SHARED_ATTACHMENT_URL_PREFIX}{attachment_id}");
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {EVENT_COLUMNS} FROM chat_session_events \
                     WHERE org_id=$1 AND session_id=$2 AND kind IN ('message.created','message.corrected') \
                       AND jsonb_path_exists(payload, '$.parts[*] ? (@.type == \"file\" && @.url == $url)', jsonb_build_object('url', $3::text)) \
                     ORDER BY sequence LIMIT 1"
                ),
                &[&org_id, &session_id, &url],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(row.as_ref().map(event_from_row))
    }

    async fn delete_attachment(
        &self,
        org_id: &str,
        session_id: &str,
        attachment_id: &str,
        now: i64,
    ) -> Result<ChatAttachment, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.admit_chat(&tx, org_id, session_id, FeatureKey::SharedChat, Requirement::ContractOnly).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        let current = tx.query_opt(&format!("SELECT {ATTACHMENT_COLUMNS} FROM chat_attachments WHERE org_id=$1 AND session_id=$2 AND id=$3 AND status<>'deleted' FOR UPDATE"), &[&org_id,&session_id,&attachment_id]).await.map_err(db)?.ok_or(StoreError::NotFound)?;
        let current = attachment_from_row(&current);
        let row = tx.query_one(&format!("UPDATE chat_attachments SET status='deleted', object_id=NULL, updated_at=$4 WHERE org_id=$1 AND session_id=$2 AND id=$3 RETURNING {ATTACHMENT_COLUMNS}"), &[&org_id,&session_id,&attachment_id,&now]).await.map_err(db)?;
        match &current.object_id {
            // Its trigger queues the key.
            Some(object) => {
                tx.execute("DELETE FROM objects WHERE org_id=$1 AND id=$2", &[&org_id, object]).await.map_err(db)?;
            }
            None => {
                tx.execute("SELECT object_queue_reclaim($1, NULL, $2)", &[&current.object_key, &now]).await.map_err(db)?;
            }
        }
        tx.commit().await.map_err(db)?;
        Ok(attachment_from_row(&row))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared_chat_scenarios as scenarios;

    fn fixture_store() -> InMemoryChatStore {
        let store = crate::store::InMemoryStore::new();
        for user in &["member","usr_invited","usr_next","usr_other","usr_outsider","usr_owner","viewer"] {
            store.add_org_member("org_1", user, cognia_tenant_auth::OrgRole::Member);
            store.add_workspace_member("org_1", "ws_1", user, cognia_tenant_auth::WorkspaceRole::Maintainer);
        }
        InMemoryChatStore::from_store(&store)
    }

    /// One workspace with three maintainers to run the scenarios in.
    fn site() -> scenarios::Site {
        use cognia_tenant_auth::{OrgRole, WorkspaceRole};
        let store = Arc::new(crate::store::InMemoryStore::new());
        store.add_workspace("org_1", "ws_1", "Design");
        let names = ["usr_owner", "usr_ann", "usr_ben"];
        for user in names {
            store.add_user(user, user);
            store.add_org_member("org_1", user, if user == "usr_owner" { OrgRole::Owner } else { OrgRole::Member });
            store.add_workspace_member("org_1", "ws_1", user, WorkspaceRole::Maintainer);
        }
        let [owner, ann, ben] = names.map(str::to_owned);
        let objects = crate::object_layer::ObjectLayer::new(
            Arc::new(crate::object_storage::ObjectStorage::in_memory()),
            Arc::new(crate::object_layer::InMemoryObjectRecords::from_store(&store)),
            crate::object_layer::ObjectLimits::default(),
        );
        let chat = Arc::new(InMemoryChatStore::from_store(&store));
        scenarios::Site { chat, store, objects: Arc::new(objects), org: "org_1".into(), ws: "ws_1".into(), owner, ann, ben }
    }

    #[tokio::test]
    async fn a_creation_is_replayed_to_its_own_workspace_and_person_in_memory() {
        scenarios::a_creation_is_replayed_to_its_own_workspace_and_person(&site()).await;
    }

    #[tokio::test]
    async fn an_abandoned_import_goes_with_all_that_landed_in_memory() {
        scenarios::an_abandoned_import_goes_with_all_that_landed(&site()).await;
    }

    #[tokio::test]
    async fn an_import_lands_whole_in_order_and_once_in_memory() {
        scenarios::an_import_lands_whole_in_order_and_once(&site()).await;
    }

    #[tokio::test]
    async fn an_import_of_a_hundred_lines_is_numbered_without_a_gap_in_memory() {
        scenarios::an_import_of_a_hundred_lines_is_numbered_without_a_gap(&site()).await;
    }

    #[tokio::test]
    async fn an_import_binds_each_attachment_to_its_first_line_in_memory() {
        scenarios::an_import_binds_each_attachment_to_its_first_line(&site()).await;
    }

    #[tokio::test]
    async fn a_member_change_leaves_the_rest_alone_in_memory() {
        scenarios::a_member_change_leaves_the_rest_alone(&site()).await;
    }

    #[tokio::test]
    async fn a_member_change_keeps_to_the_seat_they_have_in_memory() {
        scenarios::a_member_change_keeps_to_the_seat_they_have(&site()).await;
    }

    fn live_write(token: &str, now: i64) -> RunWrite<'_> {
        RunWrite {
            org_id: "org_1",
            session_id: "ses_1",
            run_id: "run",
            token_hash: token,
            now,
        }
    }

    #[tokio::test]
    async fn live_admission_rechecks_rollout_and_terminal_events_can_drain() {
        use crate::rollout::Phase;
        for feature in [FeatureKey::SharedChat, FeatureKey::SharedChatExecution] {
            for (phase, kill) in [
                (Phase::Paused, false),
                (Phase::Off, false),
                (Phase::General, true),
            ] {
                let store = fixture_store();
                store.create_session(session("create")).await.unwrap();
                store
                    .acquire_run_lease(replay_lease("usr_owner"))
                    .await
                    .unwrap();
                store.append_session_event(replay_event()).await.unwrap();
                assert!(store
                    .admit_live_frame(live_write("hash", 5), "message", 0)
                    .await
                    .is_ok());
                let mut policy = crate::rollout::tests::policy();
                policy.feature_key = feature;
                policy.phase = phase;
                policy.kill = kill;
                store
                    .tables
                    .write()
                    .feature_policies
                    .insert(feature, policy);
                let result = store
                    .admit_live_frame(live_write("hash", 5), "message", 0)
                    .await;
                if kill {
                    assert!(matches!(result, Err(StoreError::FeatureUnavailable(_))));
                } else {
                    assert!(
                        result.is_ok(),
                        "paused/off policy preserves existing writes: {result:?}"
                    );
                }
                let mut terminal = replay_event();
                terminal.kind = "run.completed".into();
                terminal.actor_id = "run:run".into();
                terminal.actor_kind = "agent".into();
                terminal.id = "terminal".into();
                terminal.operation_id = "terminal".into();
                store
                    .append_session_run_event(terminal, "run", "hash")
                    .await
                    .unwrap();
            }
        }
    }

    #[tokio::test]
    async fn live_admission_rejects_invalid_expired_and_revoked_holders() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        assert!(store
            .admit_live_frame(live_write("hash", 5), "message", 0)
            .await
            .is_err());
        store
            .acquire_run_lease(replay_lease("usr_owner"))
            .await
            .unwrap();
        assert!(store
            .admit_live_frame(live_write("wrong", 5), "message", 0)
            .await
            .is_err());
        assert!(store
            .admit_live_frame(live_write("hash", 100), "message", 0)
            .await
            .is_err());
        store
            .tables
            .write()
            .chat
            .memberships
            .get_mut(&("ses_1".into(), "usr_owner".into()))
            .unwrap()
            .role = SessionRole::Viewer;
        assert!(store
            .admit_live_frame(live_write("hash", 5), "message", 0)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn tool_detail_store_checks_are_atomic_and_old_executors_remain_compatible() {
        let store = fixture_store();
        let initial = store.create_session(session("create")).await.unwrap();
        assert_eq!(
            (initial.tool_detail, initial.tool_detail_revision),
            (ToolDetail::Summary, 0)
        );
        store
            .put_member(
                "org_1",
                "ses_1",
                "ws_1",
                "member",
                SessionRole::Member,
                false,
                false,
                "usr_owner",
                2,
            )
            .await
            .unwrap();
        assert!(matches!(
            store
                .patch_session(
                    "org_1",
                    "ses_1",
                    None,
                    None,
                    Some((ToolDetail::Full, "member")),
                    "denied",
                    1,
                    3
                )
                .await,
            Err(StoreError::Policy(_))
        ));
        let full = store
            .patch_session(
                "org_1",
                "ses_1",
                None,
                None,
                Some((ToolDetail::Full, "usr_owner")),
                "full",
                1,
                3,
            )
            .await
            .unwrap();
        assert_eq!(full.tool_detail_revision, 1);
        assert_eq!(full.policy_revision, initial.policy_revision + 2);
        let same = store
            .patch_session(
                "org_1",
                "ses_1",
                None,
                None,
                Some((ToolDetail::Full, "usr_owner")),
                "same",
                full.revision,
                3,
            )
            .await
            .unwrap();
        assert_eq!(same, full);
        store
            .acquire_run_lease(replay_lease("usr_owner"))
            .await
            .unwrap();
        let mut event = replay_event();
        event.actor_kind = "agent".into();
        event.actor_id = "run:run".into();
        event.tool_detail_revision = Some(0);
        assert!(
            matches!(store.append_session_run_event(event.clone(),"run","hash").await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale" && v["toolDetail"]=="full" && v["toolDetailRevision"]==1)
        );
        event.tool_detail_revision = None;
        store
            .append_session_run_event(event.clone(), "run", "hash")
            .await
            .unwrap();
        assert!(
            matches!(store.admit_live_frame(live_write("hash",5),"message",0).await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale")
        );
        assert!(store
            .admit_live_frame(live_write("hash", 5), "message", 1)
            .await
            .is_ok());
        let before = store
            .list_session_events("org_1", "ses_1", 0, 100)
            .await
            .unwrap();
        assert_eq!(before.len(), 1);
        event.kind = "message.corrected".into();
        event.id = "correction".into();
        event.operation_id = "correction".into();
        event.payload = serde_json::json!({"targetMessageId":"message","parts":[]});
        event.tool_detail_revision = Some(0);
        assert!(
            matches!(store.append_session_run_event(event.clone(),"run","hash").await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale")
        );
        event.tool_detail_revision = Some(1);
        store
            .append_session_run_event(event, "run", "hash")
            .await
            .unwrap();
        assert_eq!(
            store
                .list_session_events("org_1", "ses_1", 0, 100)
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn redacted_corrections_are_rejected_inside_both_memory_append_paths() {
        for run in [false, true] {
            let store = fixture_store();
            store.create_session(session("create")).await.unwrap();
            store
                .acquire_run_lease(replay_lease("usr_owner"))
                .await
                .unwrap();
            let original = replay_event();
            store.append_session_event(original.clone()).await.unwrap();
            let mut correction = original.clone();
            correction.id = "correct".into();
            correction.operation_id = "correct".into();
            correction.kind = "message.corrected".into();
            correction.payload = serde_json::json!({"targetMessageId":"message","parts":[{"type":"text","text":"corrected"}]});
            if run {
                correction.actor_kind = "agent".into();
                correction.actor_id = "run:run".into();
            }
            let append = |input| async {
                if run {
                    store.append_session_run_event(input, "run", "hash").await
                } else {
                    store.append_session_event(input).await
                }
            };
            append(correction.clone()).await.unwrap();
            let mut redaction = original;
            redaction.id = "redact".into();
            redaction.operation_id = "redact".into();
            redaction.kind = "message.redacted".into();
            redaction.payload = serde_json::json!({"targetMessageId":"message"});
            store.append_session_event(redaction).await.unwrap();
            for replay in [false, true] {
                let mut input = correction.clone();
                if !replay {
                    input.id = "late".into();
                    input.operation_id = "late".into();
                }
                let result = append(input).await;
                assert!(
                    matches!(result, Err(StoreError::Conflict(ref value)) if value["reason"] == "message_redacted"),
                    "run={run} replay={replay}: {result:?}"
                );
            }
            assert_eq!(
                store
                    .list_session_events("org_1", "ses_1", 0, 100)
                    .await
                    .unwrap()
                    .len(),
                3
            );
        }
    }

    #[test]
    fn session_discovery_qualifies_whole_columns_without_corrupting_identifiers() {
        assert_eq!(qualified_session_columns(), "s.id, s.org_id, s.workspace_id, s.title, s.status, s.isolation_scope, s.created_by_user_id, s.created_at, s.updated_at, s.revision, s.policy_revision, s.contract_version, s.tool_detail, s.tool_detail_revision, s.reply_mode, s.room_instructions, s.room_settings_revision");
    }

    fn session(operation_id: &str) -> NewSharedSession {
        NewSharedSession {
            id: "ses_1".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            title: "Shared".into(),
            status: SessionStatus::Active,
            isolation_scope: SessionIsolationScope::WorkspaceShared,
            created_by_user_id: "usr_owner".into(),
            now: 1,
            operation_id: operation_id.into(),
        }
    }

    fn replay_event() -> NewSessionEvent {
        NewSessionEvent {
            tool_detail_revision: None,
            id: "event".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: "usr_owner".into(),
            actor_label: None,
            payload: serde_json::json!({"messageId":"message","parts":[]}),
            now: 2,
            operation_id: "event-op".into(),
        }
    }

    fn replay_queue(user: &str, id: &str) -> NewChatRunQueueItem {
        NewChatRunQueueItem {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            requested_by_user_id: user.into(),
            payload: serde_json::json!({"messageId":"message","parts":[]}),
            now: 3,
            operation_id: id.into(),
        }
    }

    fn replay_lease(user: &str) -> NewChatRunLease {
        NewChatRunLease {
            id: "lease".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            run_id: "run".into(),
            holder_user_id: user.into(),
            holder_device_id: "device".into(),
            token_hash: "hash".into(),
            token_expires_at: 100,
            heartbeat_expires_at: 100,
            now: 4,
            operation_id: "lease-op".into(),
        }
    }

    fn standing_fixture() -> (crate::store::InMemoryStore, InMemoryChatStore) {
        use cognia_tenant_auth::{OrgRole, WorkspaceRole};
        let store = crate::store::InMemoryStore::new();
        store.add_workspace("org_1", "ws_1", "Workspace");
        for user in ["usr_owner", "member", "guest"] {
            store.add_user(user, user);
            store.add_org_member("org_1", user, OrgRole::Member);
            store.add_workspace_member("org_1", "ws_1", user, WorkspaceRole::Maintainer);
        }
        store.add_org_member("org_1", "usr_owner", OrgRole::Owner);
        let chat = InMemoryChatStore::from_store(&store);
        (store, chat)
    }

    fn standing_context() -> crate::store::AuthorizationContext {
        crate::store::AuthorizationContext {
            actor_user_id: "usr_owner".into(), reason: "standing regression".into(), request_id: "request".into(),
            grant_id: None, source: serde_json::json!({}), now: 5,
        }
    }

    #[tokio::test]
    async fn offboard_and_workspace_removal_revoke_members_work_and_issued_invites_but_not_guests() {
        use crate::store::Store;
        for offboard in [true, false] {
            let (store, chat) = standing_fixture();
            chat.create_session(session("create")).await.unwrap();
            chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 2).await.unwrap();
            chat.put_member("org_1", "ses_1", "ws_1", "guest", SessionRole::Member, false, true, "usr_owner", 2).await.unwrap();
            chat.enqueue_run_input(replay_queue("member", "queue")).await.unwrap();
            chat.acquire_run_lease(replay_lease("member")).await.unwrap();
            chat.create_invite(NewChatSessionInvite {
                id: "invite".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "ses_1".into(),
                token_hash: "invite-hash".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
                created_by_user_id: "member".into(), expires_at: 100, now: 3,
            }).await.unwrap();
            let revision = chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision;
            let affected = if offboard {
                store.offboard_org_member("org_1", "member", standing_context()).await.unwrap()
            } else {
                store.remove_workspace_member("org_1", "ws_1", "member", standing_context()).await.unwrap()
            };
            assert_eq!(affected, ["ses_1"]);
            assert_eq!(chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision, revision + 1);
            assert!(chat.visible_session("org_1", "ses_1", "member").await.unwrap().is_none());
            assert!(chat.claim_run_queue(replay_lease("member"), "queue", false).await.is_err());
            assert_eq!(chat.tables.read().chat.queue["queue"].0.status, "cancelled");
            assert_eq!(chat.tables.read().chat.leases["lease"].0.status, "failed");
            assert_eq!(chat.list_invites("org_1", "ses_1", 6).await.unwrap()[0].status, "revoked");
            assert!(matches!(chat.accept_invite("org_1", "invite-hash", "new-guest", 6).await, Err(StoreError::InvitationUnavailable)));
            assert!(chat.visible_session("org_1", "ses_1", "guest").await.unwrap().is_some());
            store.remove_workspace_member("org_1", "ws_1", "guest", standing_context()).await.unwrap();
            chat.enqueue_run_input(replay_queue("guest", "guest-queue")).await.unwrap();
            let mut guest_lease = replay_lease("guest");
            guest_lease.id = "guest-lease".into();
            guest_lease.run_id = "guest-run".into();
            guest_lease.operation_id = "guest-lease-op".into();
            chat.acquire_run_lease(guest_lease).await.unwrap();
            store.offboard_org_member("org_1", "guest", standing_context()).await.unwrap();
            assert_eq!(chat.tables.read().chat.leases["guest-lease"].0.status, "failed");
            assert_eq!(chat.tables.read().chat.queue["guest-queue"].0.status, "cancelled");
            assert!(chat.visible_session("org_1", "ses_1", "guest").await.unwrap().is_none());
        }
    }

    fn plan_member(user: &str, role: SessionRole, guest: bool, created_at: i64) -> SessionMembership {
        SessionMembership {
            session_id: "ses_1".into(), user_id: user.into(), role, approver: false, guest,
            display_name: None, created_at, updated_at: created_at,
        }
    }

    fn people() -> Vec<String> {
        ["creator", "writer", "senior", "member", "usr_owner"].map(str::to_owned).to_vec()
    }

    fn reclaim_audit(session_id: &str, user_id: &str) -> AuthorizationAuditEvent {
        AuthorizationAuditEvent {
            id: format!("aud_reclaim_{}", uuid::Uuid::new_v4().simple()), org_id: "org_1".into(), workspace_id: Some("ws_1".into()),
            actor_user_id: user_id.into(), target_user_id: Some(user_id.into()), invitation_id: None,
            action: "session.ownership.reclaimed".into(), old_role: None, new_role: Some("owner".into()),
            reason: "the team needs an owner".into(), request_id: "reclaim".into(), grant_id: None,
            source: serde_json::json!({"resourceId": session_id}), created_at: 7,
        }
    }

    #[test]
    fn f4_the_heir_may_be_granted_owner_and_ranks_by_role_then_tenure() {
        use cognia_tenant_auth::{membership::resolve_workspace_access, OrgRole, WorkspaceRole};
        let maintainer = resolve_workspace_access(Some(OrgRole::Member), Some(WorkspaceRole::Maintainer));
        let writer = resolve_workspace_access(Some(OrgRole::Member), Some(WorkspaceRole::Member));
        let admin = resolve_workspace_access(Some(OrgRole::Admin), None);
        // An owner row whose holder lost standing does not keep the session owned.
        let stale_owner = (plan_member("stale", SessionRole::Owner, false, 0), None);
        assert_eq!(owner_plan(&[stale_owner.clone()]), OwnerPlan::Vacant);
        assert_eq!(owner_plan(&[(plan_member("owner", SessionRole::Owner, false, 0), writer)]), OwnerPlan::Owned);
        // A plain workspace writer may own a session they created, but nobody
        // may grant them Owner, so succession skips them; guests never inherit.
        assert_eq!(owner_plan(&[
            stale_owner.clone(),
            (plan_member("writer", SessionRole::Member, false, 1), writer),
            (plan_member("guest", SessionRole::Member, true, 1), maintainer),
        ]), OwnerPlan::Vacant);
        // Session role first, then the longest-standing member, then user id.
        assert_eq!(owner_plan(&[
            stale_owner.clone(),
            (plan_member("early", SessionRole::Member, false, 1), maintainer),
            (plan_member("senior", SessionRole::Maintainer, false, 9), maintainer),
        ]), OwnerPlan::Heir { user_id: "senior".into(), previous: SessionRole::Maintainer });
        assert_eq!(owner_plan(&[
            (plan_member("late", SessionRole::Member, false, 3), maintainer),
            (plan_member("early", SessionRole::Member, false, 2), admin),
        ]), OwnerPlan::Heir { user_id: "early".into(), previous: SessionRole::Member });
        assert_eq!(owner_plan(&[
            (plan_member("b", SessionRole::Member, false, 2), maintainer),
            (plan_member("a", SessionRole::Member, false, 2), maintainer),
        ]), OwnerPlan::Heir { user_id: "a".into(), previous: SessionRole::Member });
    }

    #[tokio::test]
    async fn member_pause_hands_on_a_shared_session_and_resume_keeps_its_new_owner() {
        use crate::store::Store;
        let (store, chat) = standing_fixture();
        let mut input = session("pause-create");
        input.created_by_user_id = "member".into();
        chat.create_session(input).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "usr_owner", SessionRole::Member, false, false, "member", 2).await.unwrap();
        let change = |paused| store.set_org_member_paused("org_1", "member", paused, standing_context());
        assert_eq!(change(true).await.unwrap(), ["ses_1"]);
        assert!(chat.visible_session("org_1", "ses_1", "member").await.unwrap().is_none());
        assert!(change(false).await.unwrap().is_empty());
        let session = chat.admin_session("org_1", "ses_1").await.unwrap();
        assert_eq!(session.created_by_user_id, "member");
        let owners = chat.owned_session_counts("org_1", &people()).await.unwrap();
        assert_eq!(owners, HashMap::from([("usr_owner".to_owned(), 1)]));
        assert!(store.membership("org_1", "member", Some("ws_1")).await.unwrap().workspace_role.is_some());
    }

    #[tokio::test]
    async fn f4_offboarding_the_last_owner_hands_the_session_on_or_leaves_it_to_reclaim() {
        use crate::store::Store;
        use cognia_tenant_auth::{OrgRole, WorkspaceRole};
        let (store, chat) = standing_fixture();
        for (user, workspace_role) in [("creator", WorkspaceRole::Member), ("writer", WorkspaceRole::Member), ("senior", WorkspaceRole::Maintainer)] {
            store.add_user(user, user);
            store.add_org_member("org_1", user, OrgRole::Member);
            store.add_workspace_member("org_1", "ws_1", user, workspace_role);
        }
        for (id, op) in [("ses_1", "create-1"), ("ses_2", "create-2")] {
            let mut input = session(op);
            input.id = id.into();
            input.created_by_user_id = "creator".into();
            chat.create_session(input).await.unwrap();
            chat.put_member("org_1", id, "ws_1", "writer", SessionRole::Member, false, false, "creator", 2).await.unwrap();
        }
        chat.put_member("org_1", "ses_1", "ws_1", "senior", SessionRole::Member, false, false, "creator", 3).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "guest", SessionRole::Member, false, true, "creator", 3).await.unwrap();

        // The roster counts what offboarding would hand on.
        assert_eq!(chat.owned_session_counts("org_1", &people()).await.unwrap(), HashMap::from([("creator".to_owned(), 2)]));
        assert!(chat.owned_session_counts("org_other", &people()).await.unwrap().is_empty());
        // K02: only the people asked about are counted.
        assert!(chat.owned_session_counts("org_1", &["senior".to_owned()]).await.unwrap().is_empty());

        let affected = store.offboard_org_member("org_1", "creator", standing_context()).await.unwrap();
        assert_eq!(affected, ["ses_1", "ses_2"]);
        assert_eq!(chat.owned_session_counts("org_1", &people()).await.unwrap(), HashMap::from([("senior".to_owned(), 1)]));
        let members = chat.list_members("org_1", "ses_1").await.unwrap();
        let senior = members.iter().find(|member| member.user_id == "senior").unwrap();
        assert_eq!((senior.role, senior.approver), (SessionRole::Owner, true));
        assert_eq!(members.iter().find(|member| member.user_id == "writer").unwrap().role, SessionRole::Member);
        assert!(chat.list_members("org_1", "ses_2").await.unwrap().iter().all(|member| member.role != SessionRole::Owner));

        let audit = store.list_authorization_audit("org_1", 50).await.unwrap();
        let succeeded = audit.iter().find(|event| event.action == "session.ownership.succeeded").unwrap();
        assert_eq!((succeeded.target_user_id.as_deref(), succeeded.old_role.as_deref(), succeeded.new_role.as_deref()), (Some("senior"), Some("member"), Some("owner")));
        assert_eq!(succeeded.source["resourceId"], "ses_1");
        assert_eq!(succeeded.source["departedUserId"], "creator");
        assert_eq!(succeeded.actor_user_id, "usr_owner");
        let vacated = audit.iter().find(|event| event.action == "session.ownership.vacated").unwrap();
        assert_eq!((vacated.target_user_id.as_deref(), vacated.source["resourceId"].as_str()), (Some("creator"), Some("ses_2")));

        let ownerless = chat.ownerless_sessions_in("org_1", None).await.unwrap();
        assert_eq!(ownerless.iter().map(|s| (s.session_id.as_str(), s.member_count, s.created_by_user_id.as_str())).collect::<Vec<_>>(), [("ses_2", 1, "creator")]);
        // A plain workspace writer may not be granted Owner, even of a vacant session.
        assert!(matches!(chat.reclaim_session_ownership("org_1", "ses_2", "writer", 7, reclaim_audit("ses_2", "writer")).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.reclaim_session_ownership("org_1", "ses_1", "usr_owner", 7, reclaim_audit("ses_1", "usr_owner")).await, Err(StoreError::Refused("session_has_owner"))));
        let revision = chat.admin_session("org_1", "ses_2").await.unwrap().policy_revision;
        let reclaimed = chat.reclaim_session_ownership("org_1", "ses_2", "usr_owner", 7, reclaim_audit("ses_2", "usr_owner")).await.unwrap();
        assert_eq!((reclaimed.role, reclaimed.approver, reclaimed.guest), (SessionRole::Owner, true, false));
        assert_eq!(chat.admin_session("org_1", "ses_2").await.unwrap().policy_revision, revision + 1);
        assert!(chat.visible_session("org_1", "ses_2", "usr_owner").await.unwrap().is_some());
        assert!(chat.ownerless_sessions_in("org_1", None).await.unwrap().is_empty());
        // H01: the takeover's record is committed with it, once; refusals leave none.
        let reclaims = store.list_authorization_audit("org_1", 200).await.unwrap().into_iter()
            .filter(|event| event.action == "session.ownership.reclaimed").count();
        assert_eq!(reclaims, 1);
        assert!(matches!(chat.reclaim_session_ownership("org_1", "ses_2", "usr_owner", 8, reclaim_audit("ses_2", "usr_owner")).await, Err(StoreError::Refused("session_has_owner"))));
        assert!(matches!(chat.reclaim_session_ownership("org_1", "missing", "usr_owner", 8, reclaim_audit("missing", "usr_owner")).await, Err(StoreError::NotFound)));
    }

    #[tokio::test]
    async fn f4_a_workspace_demotion_also_keeps_the_session_owned() {
        use crate::store::Store;
        use cognia_tenant_auth::{OrgRole, WorkspaceRole};
        let (store, chat) = standing_fixture();
        for (user, workspace_role) in [("creator", WorkspaceRole::Member), ("senior", WorkspaceRole::Maintainer)] {
            store.add_user(user, user);
            store.add_org_member("org_1", user, OrgRole::Member);
            store.add_workspace_member("org_1", "ws_1", user, workspace_role);
        }
        let mut input = session("create");
        input.created_by_user_id = "creator".into();
        chat.create_session(input).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "senior", SessionRole::Member, false, false, "creator", 2).await.unwrap();
        store.set_workspace_member("org_1", "ws_1", "creator", WorkspaceRole::Viewer, standing_context()).await.unwrap();
        let members = chat.list_members("org_1", "ses_1").await.unwrap();
        assert_eq!(members.iter().find(|m| m.user_id == "creator").unwrap().role, SessionRole::Viewer);
        assert_eq!(members.iter().find(|m| m.user_id == "senior").unwrap().role, SessionRole::Owner);
        // Nothing to hand on when another owner remains.
        store.set_workspace_member("org_1", "ws_1", "creator", WorkspaceRole::Maintainer, standing_context()).await.unwrap();
        assert_eq!(store.list_authorization_audit("org_1", 50).await.unwrap().iter()
            .filter(|event| event.action.starts_with("session.ownership.")).count(), 1);
    }

    #[tokio::test]
    async fn a_revoked_manager_cannot_mutate_members_or_issue_invites_after_authorization() {
        use crate::store::Store;
        let (store, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 2).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "guest", SessionRole::Member, false, true, "usr_owner", 2).await.unwrap();
        let authorized = chat.effective_member("org_1", "ses_1", "member").await.unwrap().unwrap();
        assert!(can_act(Some(&authorized), SessionAction::ManageMembers));
        store.offboard_org_member("org_1", "member", standing_context()).await.unwrap();
        // The API's earlier authorization must not be reusable after commit.
        assert!(matches!(chat.put_member("org_1", "ses_1", "ws_1", "guest", SessionRole::Member, false, true, "member", 6).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.put_member("org_1", "ses_1", "ws_1", "guest", SessionRole::Viewer, false, true, "member", 6).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.put_member("org_1", "ses_1", "ws_1", "usr_owner", SessionRole::Owner, false, false, "member", 6).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.remove_member("org_1", "ses_1", "guest", "member", 6).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.create_invite(NewChatSessionInvite {
            id: "racing-invite".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "ses_1".into(),
            token_hash: "racing-hash".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
            created_by_user_id: "member".into(), expires_at: 100, now: 6,
        }).await, Err(StoreError::Policy(_))));
    }

    #[tokio::test]
    async fn external_session_guest_cannot_be_offboarded_from_an_org_they_never_joined() {
        use crate::store::Store;
        let (store, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        store.add_user("external", "External guest");
        chat.put_member("org_1", "ses_1", "ws_1", "external", SessionRole::Member, false, true, "usr_owner", 2).await.unwrap();
        assert!(matches!(store.offboard_org_member("org_1", "external", standing_context()).await, Err(StoreError::NotFound)));
        assert!(chat.effective_member("org_1", "ses_1", "external").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn actor_role_changes_are_rechecked_against_the_current_target_under_the_lock() {
        let (_, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Owner, true, false, "usr_owner", 2).await.unwrap();
        let actor_before = chat.effective_member("org_1", "ses_1", "member").await.unwrap().unwrap();
        assert!(crate::chat::can_change_member_role(actor_before.role, Some(SessionRole::Owner), SessionRole::Owner));
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 3).await.unwrap();
        assert!(matches!(chat.put_member("org_1", "ses_1", "ws_1", "usr_owner", SessionRole::Owner, false, false, "member", 4).await, Err(StoreError::Policy(_))));
        assert!(matches!(chat.remove_member("org_1", "ses_1", "usr_owner", "member", 4).await, Err(StoreError::Policy(_))));
        // A member still may leave their own session.
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Member, false, false, "usr_owner", 5).await.unwrap();
        chat.remove_member("org_1", "ses_1", "member", "member", 6).await.unwrap();
    }

    #[tokio::test]
    async fn offboarding_blocks_incoming_old_invites_but_not_external_guests_or_new_invites() {
        use crate::store::Store;
        let (store, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        let invite = |id: &str, target: Option<&str>, now| NewChatSessionInvite {
            id: id.into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "ses_1".into(),
            token_hash: id.into(), target_user_id: target.map(str::to_owned), role: SessionRole::Member, approver: false, guest: true,
            created_by_user_id: "usr_owner".into(), expires_at: 100, now,
        };
        chat.create_invite(invite("targeted", Some("member"), 3)).await.unwrap();
        chat.create_invite(invite("token", None, 3)).await.unwrap();
        chat.create_invite(invite("same-time", None, 5)).await.unwrap();
        store.offboard_org_member("org_1", "member", standing_context()).await.unwrap();
        assert_eq!(chat.list_invites("org_1", "ses_1", 6).await.unwrap().into_iter().find(|i| i.id == "targeted").unwrap().status, "revoked");
        assert!(matches!(chat.accept_targeted_invite("org_1", "targeted", "member", 6).await, Err(StoreError::InvitationUnavailable)));
        for token in ["targeted", "token", "same-time"] {
            assert!(matches!(chat.accept_invite("org_1", token, "member", 6).await, Err(StoreError::InvitationUnavailable)), "{token}");
        }
        assert!(chat.effective_member("org_1", "ses_1", "member").await.unwrap().is_none());
        let (_, external) = chat.accept_invite("org_1", "token", "external", 6).await.unwrap();
        assert!(external.guest);
        chat.create_invite(invite("new-token", None, 6)).await.unwrap();
        let (_, readmitted) = chat.accept_invite("org_1", "new-token", "member", 7).await.unwrap();
        assert!(readmitted.guest);
    }

    #[tokio::test]
    async fn losing_a_workspace_seat_keeps_an_org_admins_session_standing() {
        use crate::store::Store;
        use cognia_tenant_auth::OrgRole;
        let (store, chat) = standing_fixture();
        store.add_org_member("org_1", "member", OrgRole::Admin);
        chat.create_session(session("create")).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 2).await.unwrap();
        let revision = chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision;
        let affected = store.remove_workspace_member("org_1", "ws_1", "member", standing_context()).await.unwrap();
        assert!(affected.is_empty(), "an org admin still traverses the workspace");
        assert_eq!(chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision, revision);
        let member = chat.effective_member("org_1", "ses_1", "member").await.unwrap().unwrap();
        assert_eq!(member.role, SessionRole::Maintainer);
        assert!(member.approver);
    }

    #[tokio::test]
    async fn workspace_demotions_cap_roles_and_clear_viewer_approver_atomically() {
        use crate::store::Store;
        use cognia_tenant_auth::WorkspaceRole;
        let (store, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 2).await.unwrap();
        let before = chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision;
        assert!(store.set_workspace_member("org_1", "ws_1", "member", WorkspaceRole::Member, standing_context()).await.unwrap().is_empty());
        let member = chat.effective_member("org_1", "ses_1", "member").await.unwrap().unwrap();
        assert_eq!(member.role, SessionRole::Maintainer);
        assert!(member.approver, "writer standing preserves existing session management");
        store.set_workspace_member("org_1", "ws_1", "member", WorkspaceRole::Viewer, standing_context()).await.unwrap();
        let member = chat.effective_member("org_1", "ses_1", "member").await.unwrap().unwrap();
        assert_eq!(member.role, SessionRole::Viewer);
        assert!(!member.approver);
        assert_eq!(chat.tables.read().chat.memberships[&("ses_1".into(), "member".into())].role, SessionRole::Viewer);
        assert_eq!(chat.admin_session("org_1", "ses_1").await.unwrap().policy_revision, before + 1);
    }

    #[tokio::test]
    async fn workspace_cleanup_is_scoped_and_org_cleanup_returns_sessions_in_order() {
        use crate::store::Store;
        let (store, chat) = standing_fixture();
        store.add_workspace_member("org_1", "ws_2", "member", cognia_tenant_auth::WorkspaceRole::Member);
        for (id, workspace, guest) in [("ses_z", "ws_1", false), ("ses_a", "ws_2", false), ("ses_guest", "ws_1", true)] {
            let mut input = session(id);
            input.id = id.into();
            input.workspace_id = workspace.into();
            chat.create_session(input).await.unwrap();
            chat.put_member("org_1", id, workspace, "member", SessionRole::Member, false, guest, "usr_owner", 2).await.unwrap();
        }
        // The membership is already at or below the new ceiling: nothing the
        // person may do changed, so no revision bump and no ticket revocation.
        let before = chat.admin_session("org_1", "ses_z").await.unwrap().policy_revision;
        assert!(store.set_workspace_member("org_1", "ws_1", "member", cognia_tenant_auth::WorkspaceRole::Member, standing_context()).await.unwrap().is_empty());
        assert_eq!(chat.admin_session("org_1", "ses_z").await.unwrap().policy_revision, before);
        assert_eq!(store.offboard_org_member("org_1", "member", standing_context()).await.unwrap(), ["ses_a", "ses_guest", "ses_z"]);
        assert!(chat.effective_member("org_1", "ses_guest", "member").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn legacy_standing_is_fenced_before_cleanup_and_audit_repairs_it() {
        let (store, chat) = standing_fixture();
        chat.create_session(session("create")).await.unwrap();
        chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Maintainer, true, false, "usr_owner", 2).await.unwrap();
        chat.acquire_run_lease(replay_lease("member")).await.unwrap();
        let approval = chat.create_approval(NewChatApprovalRequest {
            id: "approval".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "ses_1".into(),
            run_id: "run".into(), action: "delete".into(), risk: "high".into(), requested_by_user_id: "member".into(),
            expires_at: 90, now: 4, operation_id: "approval-op".into(),
        }).await.unwrap();
        chat.create_invite(NewChatSessionInvite {
            id: "invite".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "ses_1".into(),
            token_hash: "invite-hash".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
            created_by_user_id: "member".into(), expires_at: 100, now: 3,
        }).await.unwrap();
        // Simulate an old offboarding that left all session rows intact.
        store.tables.write().org_memberships.remove(&("org_1".into(), "member".into()));
        store.tables.write().workspace_memberships.remove(&("org_1".into(), "ws_1".into(), "member".into()));
        assert!(chat.visible_session("org_1", "ses_1", "member").await.unwrap().is_none());
        assert!(chat.list_sessions("org_1", "member", None).await.unwrap().is_empty());
        assert!(!chat.list_members("org_1", "ses_1").await.unwrap().iter().any(|m| m.user_id == "member"));
        assert!(chat.resolve_approval("org_1", "ses_1", "approval", "member", "approved", approval.revision, 5).await.is_err());
        assert!(matches!(chat.accept_invite("org_1", "invite-hash", "new-guest", 5).await, Err(StoreError::InvitationUnavailable)));
        let dry = chat.audit_standing(false, 1, 5).unwrap();
        assert_eq!(dry.missing_standing, 1);
        assert_eq!(dry.issues[0].user_id, "member");
        assert!(chat.tables.read().chat.memberships.contains_key(&("ses_1".into(), "member".into())));
        let applied = chat.audit_standing(true, 1, 5).unwrap();
        assert_eq!(applied.applied, 1);
        assert_eq!(chat.tables.read().chat.leases["lease"].0.status, "failed");
        assert!(chat.audit_standing(false, 1, 5).unwrap().issues.is_empty());
    }

    #[tokio::test]
    async fn legacy_demotion_fences_heartbeat_completion_and_caps_listing_without_writes() {
        use cognia_tenant_auth::WorkspaceRole;
        for heartbeat in [true, false] {
            let (store, chat) = standing_fixture();
            chat.create_session(session("create")).await.unwrap();
            chat.put_member("org_1", "ses_1", "ws_1", "member", SessionRole::Member, true, false, "usr_owner", 2).await.unwrap();
            chat.acquire_run_lease(replay_lease("member")).await.unwrap();
            store.add_workspace_member("org_1", "ws_1", "member", WorkspaceRole::Viewer);
            let member = chat.list_members("org_1", "ses_1").await.unwrap().into_iter().find(|m| m.user_id == "member").unwrap();
            assert_eq!(member.role, SessionRole::Viewer);
            assert!(!member.approver);
            let result = if heartbeat {
                chat.heartbeat_run_lease("org_1", "ses_1", "lease", "member", "device", "hash", 90, 5).await
            } else {
                chat.release_run_lease("org_1", "ses_1", "lease", "member", "device", "hash", 5, "completed").await
            };
            assert!(result.is_err());
            assert_eq!(chat.tables.read().chat.leases["lease"].0.status, "failed");
            assert_eq!(chat.audit_standing(true, 1, 6).unwrap().applied, 1);
        }
    }

    #[tokio::test]
    async fn semantic_event_replays_reject_changed_payload_kind_or_actor() {
        for run_event in [false, true] {
            let store = fixture_store();
            store.create_session(session("create")).await.unwrap();
            store
                .acquire_run_lease(replay_lease("usr_owner"))
                .await
                .unwrap();
            let input = replay_event();
            let append = |input| async {
                if run_event {
                    store.append_session_run_event(input, "run", "hash").await
                } else {
                    store.append_session_event(input).await
                }
            };
            let first = append(input.clone()).await.unwrap();
            let mut retry = input.clone();
            retry.id = "regenerated-id".into();
            retry.now = 5;
            assert_eq!(append(retry).await.unwrap(), first);
            for field in ["payload", "kind", "actor", "actor-kind"] {
                let mut changed = input.clone();
                match field {
                    "payload" => changed.payload["parts"] = serde_json::json!(["changed"]),
                    "kind" => changed.kind = "message.corrected".into(),
                    "actor" => changed.actor_id = "other".into(),
                    _ => changed.actor_kind = "guest".into(),
                }
                assert!(
                    matches!(append(changed).await, Err(StoreError::Conflict(_))),
                    "{field}"
                );
            }
            assert_eq!(
                store
                    .list_session_events("org_1", "ses_1", 0, 100)
                    .await
                    .unwrap()
                    .len(),
                1
            );
        }
    }

    #[tokio::test]
    async fn semantic_queue_replays_preserve_boundary_and_reject_changed_request() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        let input = replay_queue("usr_owner", "queue");
        let first = store.enqueue_run_input(input.clone()).await.unwrap();
        store.append_session_event(replay_event()).await.unwrap();
        let mut retry = input.clone();
        retry.id = "regenerated-id".into();
        retry.now = 5;
        retry.payload["contextSequence"] = serde_json::json!(500);
        let replay = store.enqueue_run_input(retry).await.unwrap();
        assert_eq!(replay.id, first.id);
        assert_eq!(replay.payload, first.payload);
        for field in ["message", "actor", "parts"] {
            let mut changed = input.clone();
            match field {
                "message" => changed.payload["messageId"] = serde_json::json!("different"),
                "actor" => changed.requested_by_user_id = "other".into(),
                _ => changed.payload["parts"] = serde_json::json!(["changed"]),
            }
            assert!(
                matches!(
                    store.enqueue_run_input(changed).await,
                    Err(StoreError::Conflict(_))
                ),
                "{field}"
            );
        }
    }

    #[tokio::test]
    async fn permission_loss_cancels_queued_requests_and_fails_only_live_leases() {
        for remove in [false, true] {
            let store = fixture_store();
            store.create_session(session("create")).await.unwrap();
            store
                .put_member(
                    "org_1",
                    "ses_1",
                    "ws_1",
                    "member",
                    SessionRole::Member,
                    false,
                    false,
                    "usr_owner",
                    2,
                )
                .await
                .unwrap();
            store
                .enqueue_run_input(replay_queue("member", "revoked"))
                .await
                .unwrap();
            store
                .enqueue_run_input(replay_queue("usr_owner", "next"))
                .await
                .unwrap();
            store
                .acquire_run_lease(replay_lease("member"))
                .await
                .unwrap();
            if remove {
                store
                    .remove_member("org_1", "ses_1", "member", "usr_owner", 5)
                    .await
                    .unwrap();
            } else {
                store
                    .put_member(
                        "org_1",
                        "ses_1",
                        "ws_1",
                        "member",
                        SessionRole::Viewer,
                        false,
                        false,
                        "usr_owner",
                        5,
                    )
                    .await
                    .unwrap();
            }
            assert!(store
                .validate_run_token("org_1", "ses_1", "run", "hash", 6)
                .await
                .is_err());
            assert_eq!(
                store
                    .list_run_queue("org_1", "ses_1")
                    .await
                    .unwrap()
                    .iter()
                    .map(|item| item.id.as_str())
                    .collect::<Vec<_>>(),
                vec!["next"]
            );
            let mut lease = replay_lease("usr_owner");
            lease.id = "next-lease".into();
            lease.run_id = "next-run".into();
            lease.operation_id = "next-claim".into();
            lease.now = 6;
            assert!(store.claim_run_queue(lease, "next", true).await.is_ok());
        }
    }

    #[tokio::test]
    async fn claim_cancels_legacy_ineligible_heads_without_blocking_the_next_request() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        store
            .enqueue_run_input(replay_queue("usr_owner", "stale"))
            .await
            .unwrap();
        store
            .enqueue_run_input(replay_queue("usr_owner", "next"))
            .await
            .unwrap();
        // Simulate a queued row written before revocation cleanup existed.
        store
            .tables
            .write()
            .chat.queue
            .get_mut("stale")
            .unwrap()
            .0
            .requested_by_user_id = "removed".into();
        assert!(store
            .claim_run_queue(replay_lease("usr_owner"), "next", false)
            .await
            .is_ok());
        assert_eq!(store.tables.read().chat.queue["stale"].0.status, "cancelled");
    }

    #[tokio::test]
    async fn queue_claim_replay_is_bound_to_the_original_queue_item() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        store
            .enqueue_run_input(replay_queue("usr_owner", "first"))
            .await
            .unwrap();
        store
            .enqueue_run_input(replay_queue("usr_owner", "second"))
            .await
            .unwrap();
        let lease = replay_lease("usr_owner");
        let original = store
            .claim_run_queue(lease.clone(), "first", false)
            .await
            .unwrap();
        assert_eq!(
            store
                .claim_run_queue(lease.clone(), "first", false)
                .await
                .unwrap()
                .0,
            original.0
        );
        assert!(matches!(
            store.claim_run_queue(lease.clone(), "second", false).await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            store.list_run_queue("org_1", "ses_1").await.unwrap()[0].id,
            "second"
        );
    }

    #[tokio::test]
    async fn queue_claim_rejects_a_legacy_lease_with_no_durable_queue_binding() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        store
            .enqueue_run_input(replay_queue("usr_owner", "queue"))
            .await
            .unwrap();
        let lease = replay_lease("usr_owner");
        store.acquire_run_lease(lease.clone()).await.unwrap();
        assert!(matches!(
            store.claim_run_queue(lease, "queue", false).await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            store.list_run_queue("org_1", "ses_1").await.unwrap().len(),
            1
        );
    }

    #[tokio::test]
    async fn membership_updates_preserve_owner_scope_and_terminal_lease_history() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        assert!(store
            .put_member(
                "org_1",
                "ses_1",
                "ws_1",
                "usr_owner",
                SessionRole::Viewer,
                false,
                false,
                "usr_owner",
                2
            )
            .await
            .is_err());
        assert!(store
            .remove_member("other-org", "ses_1", "usr_owner", "usr_owner", 2)
            .await
            .is_err());
        let (session, owner) = store
            .visible_session("org_1", "ses_1", "usr_owner")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(owner.role, SessionRole::Owner);
        assert_eq!(session.policy_revision, 1);
        store
            .put_member(
                "org_1",
                "ses_1",
                "ws_1",
                "member",
                SessionRole::Member,
                false,
                false,
                "usr_owner",
                2,
            )
            .await
            .unwrap();
        store
            .acquire_run_lease(replay_lease("member"))
            .await
            .unwrap();
        store
            .release_run_lease(
                "org_1", "ses_1", "lease", "member", "device", "hash", 5, "released",
            )
            .await
            .unwrap();
        store
            .remove_member("org_1", "ses_1", "member", "usr_owner", 6)
            .await
            .unwrap();
        assert!(store.release_run_lease("org_1", "ses_1", "lease", "member", "device", "hash", 7, "completed").await.is_err());
        assert_eq!(store.tables.read().chat.leases["lease"].0.status, "released");
        assert!(store
            .acquire_run_lease(replay_lease("member"))
            .await
            .is_err());
        assert!(store
            .enqueue_run_input(replay_queue("member", "late"))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn accepting_an_invite_never_changes_an_existing_members_capabilities() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        store
            .put_member(
                "org_1",
                "ses_1",
                "ws_1",
                "viewer",
                SessionRole::Viewer,
                false,
                true,
                "usr_owner",
                2,
            )
            .await
            .unwrap();
        for (user, role) in [
            ("usr_owner", SessionRole::Viewer),
            ("viewer", SessionRole::Maintainer),
        ] {
            let before = store
                .visible_session("org_1", "ses_1", user)
                .await
                .unwrap()
                .unwrap()
                .1;
            store
                .create_invite(NewChatSessionInvite {
                    id: format!("invite-{user}"),
                    org_id: "org_1".into(),
                    workspace_id: "ws_1".into(),
                    session_id: "ses_1".into(),
                    token_hash: user.into(),
                    target_user_id: Some(user.into()),
                    role,
                    approver: false,
                    guest: false,
                    created_by_user_id: "usr_owner".into(),
                    expires_at: 100,
                    now: 3,
                })
                .await
                .unwrap();
            let (invite, member) = store.accept_invite("org_1", user, user, 4).await.unwrap();
            assert_eq!(invite.status, "accepted");
            assert_eq!(member, before);
        }
    }

    #[tokio::test]
    async fn creation_is_idempotent_and_only_the_owner_can_discover_the_session() {
        let store = fixture_store();
        let first = store.create_session(session("op_1")).await.unwrap();
        let replay = store.create_session(session("op_1")).await.unwrap();
        assert_eq!(first, replay);
        assert_eq!(
            store
                .list_sessions("org_1", "usr_owner", None)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(store
            .list_sessions("org_1", "usr_outsider", None)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn lease_retries_and_mutations_are_bound_to_the_session_run_user_device_and_token() {
        let store = fixture_store();
        store.create_session(session("create")).await.unwrap();
        let input = NewChatRunLease {
            id: "lease".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            run_id: "run".into(),
            holder_user_id: "usr_owner".into(),
            holder_device_id: "device".into(),
            token_hash: "digest".into(),
            token_expires_at: 100,
            heartbeat_expires_at: 50,
            now: 2,
            operation_id: "acquire".into(),
        };
        let lease = store.acquire_run_lease(input.clone()).await.unwrap();
        assert_eq!(store.acquire_run_lease(input.clone()).await.unwrap(), lease);
        let original = NewSessionEvent {
            tool_detail_revision: None,
            id: "original".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: "usr_owner".into(),
            actor_label: None,
            payload: serde_json::json!({"messageId":"message", "role":"user", "parts":[{"type":"text", "text":"original"}]}),
            now: 3,
            operation_id: "original-op".into(),
        };
        let durable = store.append_session_event(original.clone()).await.unwrap();
        assert_eq!(
            store.append_session_event(original.clone()).await.unwrap(),
            durable
        );
        let mut replacement = original;
        replacement.id = "replacement".into();
        replacement.operation_id = "replacement-op".into();
        replacement.actor_id = "another-member".into();
        replacement.payload["parts"] = serde_json::json!([]);
        assert!(matches!(
            store.append_session_event(replacement.clone()).await,
            Err(StoreError::Conflict(_))
        ));
        replacement.actor_kind = "agent".into();
        replacement.actor_id = "run:run".into();
        assert!(matches!(
            store
                .append_session_run_event(replacement, "run", "digest")
                .await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            store
                .list_session_events("org_1", "ses_1", 0, 100)
                .await
                .unwrap(),
            vec![durable]
        );
        for field in ["token", "device", "user", "run"] {
            let mut replay = input.clone();
            match field {
                "token" => replay.token_hash = "other".into(),
                "device" => replay.holder_device_id = "other".into(),
                "user" => replay.holder_user_id = "other".into(),
                _ => replay.run_id = "other".into(),
            }
            assert!(matches!(
                store.acquire_run_lease(replay).await,
                Err(StoreError::NotFound)
            ));
        }
        for (session, user, device, token) in [
            ("other", "usr_owner", "device", "digest"),
            ("ses_1", "other", "device", "digest"),
            ("ses_1", "usr_owner", "other", "digest"),
            ("ses_1", "usr_owner", "device", "other"),
        ] {
            assert!(matches!(
                store
                    .heartbeat_run_lease("org_1", session, "lease", user, device, token, 80, 3)
                    .await,
                Err(StoreError::NotFound)
            ));
            assert!(matches!(
                store
                    .release_run_lease("org_1", session, "lease", user, device, token, 3, "failed")
                    .await,
                Err(StoreError::NotFound)
            ));
        }
        assert!(matches!(
            store
                .heartbeat_run_lease(
                    "org_1",
                    "ses_1",
                    "lease",
                    "usr_owner",
                    "device",
                    "digest",
                    120,
                    50
                )
                .await,
            Err(StoreError::NotFound)
        ));
        // Expired executors may clean up only their own durable lease, without renewing execution.
        let released = store
            .release_run_lease(
                "org_1",
                "ses_1",
                "lease",
                "usr_owner",
                "device",
                "digest",
                101,
                "failed",
            )
            .await
            .unwrap();
        assert_eq!(released.status, "failed");
        assert!(store
            .release_run_lease(
                "org_1",
                "ses_1",
                "lease",
                "usr_owner",
                "device",
                "digest",
                102,
                "failed"
            )
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn session_patch_is_revision_checked_idempotent_and_advances_policy() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        let active = store
            .patch_session(
                "org_1",
                "ses_1",
                None,
                Some(SessionStatus::Archived),
                None,
                "op_patch",
                1,
                2,
            )
            .await
            .unwrap();
        assert_eq!(active.status, SessionStatus::Archived);
        assert_eq!(active.revision, 2);
        assert_eq!(active.policy_revision, 2);
        assert_eq!(
            store
                .patch_session(
                    "org_1",
                    "ses_1",
                    None,
                    Some(SessionStatus::Archived),
                    None,
                    "op_patch",
                    1,
                    3,
                )
                .await
                .unwrap(),
            active
        );
        assert!(matches!(
            store
                .patch_session(
                    "org_1",
                    "ses_1",
                    Some("stale"),
                    None,
                    None,
                    "op_stale",
                    1,
                    3
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn invitation_is_single_use_target_bound_and_guest_capped() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        assert!(matches!(
            store
                .create_invite(NewChatSessionInvite {
                    id: "inv_bad".into(),
                    org_id: "org_1".into(),
                    workspace_id: "ws_1".into(),
                    session_id: "ses_1".into(),
                    token_hash: "bad".into(),
                    target_user_id: None,
                    role: SessionRole::Maintainer,
                    approver: false,
                    guest: true,
                    created_by_user_id: "usr_owner".into(),
                    expires_at: 100,
                    now: 2,
                })
                .await,
            Err(StoreError::Policy(_))
        ));
        store
            .create_invite(NewChatSessionInvite {
                id: "inv_1".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                token_hash: "hash".into(),
                target_user_id: Some("usr_invited".into()),
                role: SessionRole::Member,
                approver: false,
                guest: true,
                created_by_user_id: "usr_owner".into(),
                expires_at: 100,
                now: 2,
            })
            .await
            .unwrap();
        assert!(matches!(
            store.accept_invite("org_1", "hash", "usr_other", 3).await,
            Err(StoreError::InvitationUnavailable)
        ));
        let (_, membership) = store
            .accept_invite("org_1", "hash", "usr_invited", 3)
            .await
            .unwrap();
        assert!(membership.guest);
        assert!(matches!(
            store.accept_invite("org_1", "hash", "usr_invited", 4).await,
            Err(StoreError::InvitationUnavailable)
        ));
    }

    #[tokio::test]
    async fn approval_resolution_is_compare_and_consume() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store
            .acquire_run_lease(NewChatRunLease {
                id: "lease_1".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                run_id: "run_1".into(),
                holder_user_id: "usr_owner".into(),
                holder_device_id: "dev_1".into(),
                token_hash: "hash".into(),
                token_expires_at: 100,
                heartbeat_expires_at: 100,
                now: 2,
                operation_id: "lease_op".into(),
            })
            .await
            .unwrap();
        let approval = store
            .create_approval(NewChatApprovalRequest {
                id: "approval_1".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                run_id: "run_1".into(),
                action: "filesystem.delete".into(),
                risk: "high".into(),
                requested_by_user_id: "usr_owner".into(),
                expires_at: 90,
                now: 3,
                operation_id: "approval_op".into(),
            })
            .await
            .unwrap();
        let resolved = store
            .resolve_approval(
                "org_1",
                "ses_1",
                "approval_1",
                "usr_owner",
                "approved",
                approval.revision,
                4,
            )
            .await
            .unwrap();
        assert_eq!(resolved.status, "approved");
        assert!(matches!(
            store
                .resolve_approval(
                    "org_1",
                    "ses_1",
                    "approval_1",
                    "usr_owner",
                    "approved",
                    approval.revision,
                    5,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn attachment_metadata_requires_pending_before_commit() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        let attachment = store.create_attachment(new_attachment("attachment_1", "usr_owner")).await.unwrap();
        assert_eq!(attachment.status, "pending");
        // Nothing uploaded yet: there is nothing to commit.
        assert!(matches!(
            store.commit_attachment("org_1", "ses_1", "attachment_1", None, 3).await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_upload_incomplete"
        ));
        upload(&store, "attachment_1", "obj_1");
        let available = store
            .commit_attachment("org_1", "ses_1", "attachment_1", None, 3)
            .await
            .unwrap();
        assert_eq!(available.status, "available");
        assert_eq!(object_status(&store, "obj_1"), Some(crate::object_layer::ObjectStatus::Referenced));
        assert_eq!(
            store
                .commit_attachment("org_1", "ses_1", "attachment_1", None, 4)
                .await
                .unwrap(),
            available
        );
        assert!(matches!(
            store
                .commit_attachment("org_1", "ses_1", "attachment_1", Some("different-event"), 4)
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    fn new_attachment(id: &str, creator: &str) -> NewChatAttachment {
        NewChatAttachment {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            object_key: format!("org/ws/session/{id}"),
            file_name: "report.txt".into(),
            media_type: "text/plain".into(),
            byte_length: 5,
            sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".into(),
            created_by_user_id: creator.into(),
            now: 2,
        }
    }

    /// What the upload route leaves behind: a stored object the attachment
    /// points at.
    fn upload(store: &InMemoryChatStore, attachment_id: &str, object_id: &str) {
        let key = format!("org_1/ws_1/chat-attachments/{object_id}");
        crate::object_layer::memory::insert_object(
            &mut store.tables.write(),
            crate::object_layer::ObjectRecord {
                id: object_id.into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                purpose: crate::object_layer::ObjectPurpose::ChatAttachment,
                storage_key: key.clone(),
                byte_length: 5,
                sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".into(),
                media_type: "text/plain".into(),
                status: crate::object_layer::ObjectStatus::Stored,
                created_by_user_id: Some("usr_owner".into()),
                expires_at: None,
                created_at: 2,
                updated_at: 2,
            },
        )
        .unwrap();
        futures_util::FutureExt::now_or_never(store.attach_object("org_1", "ses_1", attachment_id, object_id, &key, 2))
            .expect("in-memory call completes at once")
            .unwrap();
    }

    fn object_status(store: &InMemoryChatStore, object_id: &str) -> Option<crate::object_layer::ObjectStatus> {
        store.tables.read().objects.objects.get(object_id).map(|object| object.status)
    }

    fn message_naming(id: &str, operation: &str, actor: &str, attachments: &[&str]) -> NewSessionEvent {
        NewSessionEvent {
            tool_detail_revision: None,
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: actor.into(),
            actor_label: None,
            payload: serde_json::json!({
                "messageId": format!("msg_{id}"),
                "role": "user",
                "parts": attachments
                    .iter()
                    .map(|attachment| serde_json::json!({
                        "type": "file",
                        "mediaType": "text/plain",
                        "url": format!("{SHARED_ATTACHMENT_URL_PREFIX}{attachment}"),
                    }))
                    .collect::<Vec<_>>(),
            }),
            now: 5,
            operation_id: operation.into(),
        }
    }

    #[test]
    fn a_message_names_each_shared_attachment_once_in_order() {
        let payload = serde_json::json!({ "parts": [
            { "type": "text", "text": "cognia://shared-attachment/not-a-file" },
            { "type": "file", "url": "cognia://shared-attachment/b" },
            { "type": "file", "url": "data:text/plain;base64,aGk=" },
            { "type": "file", "url": "cognia://shared-attachment/a" },
            { "type": "file", "url": "cognia://shared-attachment/b" },
        ]});
        assert_eq!(shared_attachment_ids(&payload), vec!["b".to_string(), "a".to_string()]);
        assert!(shared_attachment_ids(&serde_json::json!({ "targetMessageId": "m" })).is_empty());
    }

    #[tokio::test]
    async fn appending_a_message_binds_its_attachments_in_the_same_step() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        for (attachment, object) in [("att_a", "obj_a"), ("att_b", "obj_b")] {
            store.create_attachment(new_attachment(attachment, "usr_owner")).await.unwrap();
            upload(&store, attachment, object);
        }
        let ids = vec!["att_a".to_string(), "att_b".to_string()];
        let event = store
            .append_session_event_with_attachments(message_naming("evt_1", "op_msg", "usr_owner", &["att_a", "att_b"]), &ids)
            .await
            .unwrap();
        for (attachment, object) in [("att_a", "obj_a"), ("att_b", "obj_b")] {
            let bound = store.get_attachment("org_1", "ses_1", attachment).await.unwrap();
            assert_eq!((bound.status.as_str(), bound.event_id.as_deref()), ("available", Some("evt_1")));
            assert_eq!(object_status(&store, object), Some(crate::object_layer::ObjectStatus::Referenced));
        }
        // A lost response: the retry returns the same event and binds nothing again.
        let mut retry = message_naming("evt_1", "op_msg", "usr_owner", &["att_a", "att_b"]);
        retry.id = "evt_2".into();
        let again = store.append_session_event_with_attachments(retry, &ids).await.unwrap();
        assert_eq!(again.id, event.id);
        // A client that still commits after appending is answered as before.
        let committed = store
            .commit_attachment("org_1", "ses_1", "att_a", Some("evt_1"), 6)
            .await
            .unwrap();
        assert_eq!(committed.event_id.as_deref(), Some("evt_1"));
        assert!(store.commit_attachment("org_1", "ses_1", "att_a", Some("evt_x"), 6).await.is_err());
        // A correction naming the same attachments again binds nothing new.
        let mut correction = message_naming("evt_3", "op_fix", "usr_owner", &["att_a"]);
        correction.kind = "message.corrected".into();
        correction.payload["targetMessageId"] = serde_json::json!("msg_evt_1");
        store
            .append_session_event_with_attachments(correction, &["att_a".to_string()])
            .await
            .unwrap();
        assert_eq!(
            store.get_attachment("org_1", "ses_1", "att_a").await.unwrap().event_id.as_deref(),
            Some("evt_1")
        );
    }

    #[tokio::test]
    async fn one_attachment_that_cannot_be_bound_refuses_the_whole_message() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store.create_attachment(new_attachment("att_ok", "usr_owner")).await.unwrap();
        upload(&store, "att_ok", "obj_ok");
        store.create_attachment(new_attachment("att_missing", "usr_owner")).await.unwrap();
        let ids = vec!["att_ok".to_string(), "att_missing".to_string()];
        let refused = store
            .append_session_event_with_attachments(message_naming("evt_1", "op_1", "usr_owner", &["att_ok", "att_missing"]), &ids)
            .await;
        assert!(matches!(
            refused,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_upload_incomplete" && reason["attachmentId"] == "att_missing"
        ));
        // Nothing moved: no event, the uploaded attachment still pending.
        assert!(store.list_session_events("org_1", "ses_1", 0, 10).await.unwrap().is_empty());
        assert_eq!(store.get_attachment("org_1", "ses_1", "att_ok").await.unwrap().status, "pending");
        assert_eq!(object_status(&store, "obj_ok"), Some(crate::object_layer::ObjectStatus::Stored));

        // Another person's pending upload cannot be claimed by naming it.
        store.create_attachment(new_attachment("att_theirs", "usr_other")).await.unwrap();
        upload(&store, "att_theirs", "obj_theirs");
        assert!(matches!(
            store
                .append_session_event_with_attachments(message_naming("evt_2", "op_2", "usr_owner", &["att_theirs"]), &["att_theirs".to_string()])
                .await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_not_owned"
        ));
        assert!(matches!(
            store
                .append_session_event_with_attachments(message_naming("evt_3", "op_3", "usr_owner", &["att_nobody"]), &["att_nobody".to_string()])
                .await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_unknown"
        ));
        store.delete_attachment("org_1", "ses_1", "att_ok", 6).await.unwrap();
        assert!(matches!(
            store
                .append_session_event_with_attachments(message_naming("evt_4", "op_4", "usr_owner", &["att_ok"]), &["att_ok".to_string()])
                .await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_unavailable"
        ));
    }

    #[tokio::test]
    async fn an_object_collected_before_the_message_refuses_it() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store.create_attachment(new_attachment("att_old", "usr_owner")).await.unwrap();
        upload(&store, "att_old", "obj_old");
        // The reaper took the unreferenced object: the attachment lets go of it.
        crate::object_layer::memory::delete_object(&mut store.tables.write(), "obj_old", 7);
        assert_eq!(store.get_attachment("org_1", "ses_1", "att_old").await.unwrap().object_id, None);
        assert!(matches!(
            store
                .append_session_event_with_attachments(message_naming("evt_1", "op_1", "usr_owner", &["att_old"]), &["att_old".to_string()])
                .await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_upload_incomplete"
        ));
    }

    #[tokio::test]
    async fn a_new_upload_replaces_the_earlier_one_and_deleting_releases_the_object() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store.create_attachment(new_attachment("att", "usr_owner")).await.unwrap();
        upload(&store, "att", "obj_first");
        upload(&store, "att", "obj_second");
        assert_eq!(object_status(&store, "obj_first"), None, "the first upload is released");
        let attachment = store.get_attachment("org_1", "ses_1", "att").await.unwrap();
        assert_eq!(attachment.object_id.as_deref(), Some("obj_second"));
        assert_eq!(attachment.object_key, "org_1/ws_1/chat-attachments/obj_second");
        let deleted = store.delete_attachment("org_1", "ses_1", "att", 9).await.unwrap();
        assert_eq!((deleted.status.as_str(), deleted.object_id), ("deleted", None));
        assert_eq!(object_status(&store, "obj_second"), None);
        let queued: Vec<String> = store
            .tables
            .read()
            .objects
            .reclaim_keys_for_test();
        for key in ["org_1/ws_1/chat-attachments/obj_first", "org_1/ws_1/chat-attachments/obj_second"] {
            assert!(queued.iter().any(|queued| queued == key), "{key} queued");
        }
    }

    #[tokio::test]
    async fn the_earliest_message_naming_an_attachment_is_found_for_repair() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store.create_attachment(new_attachment("att", "usr_owner")).await.unwrap();
        // Published before binding existed: the message names a pending attachment.
        store.append_session_event(message_naming("evt_1", "op_1", "usr_owner", &["att"])).await.unwrap();
        store.append_session_event(message_naming("evt_2", "op_2", "usr_owner", &["att"])).await.unwrap();
        let named = store.attachment_reference_event("org_1", "ses_1", "att").await.unwrap();
        assert_eq!(named.map(|event| event.id).as_deref(), Some("evt_1"));
        assert!(store.attachment_reference_event("org_1", "ses_1", "other").await.unwrap().is_none());
        // Its bytes cannot be verified: readers get a placeholder.
        let unavailable = store.mark_attachment_unavailable("org_1", "ses_1", "att", 8).await.unwrap();
        assert_eq!(unavailable.status, "unavailable");
        // They turn up later: it binds to the message that named it.
        upload(&store, "att", "obj_late");
        assert!(matches!(
            store.commit_attachment("org_1", "ses_1", "att", Some("evt_9"), 9).await,
            Err(StoreError::Conflict(reason)) if reason["reason"] == "attachment_not_referenced"
        ));
        let bound = store.commit_attachment("org_1", "ses_1", "att", Some("evt_1"), 9).await.unwrap();
        assert_eq!((bound.status.as_str(), bound.event_id.as_deref()), ("available", Some("evt_1")));
    }

    #[tokio::test]
    async fn queue_claim_is_fifo_idempotent_and_requires_explicit_takeover() {
        let store = fixture_store();
        store.create_session(session("op")).await.unwrap();
        store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: "context".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                kind: "message.created".into(),
                actor_kind: "human".into(),
                actor_id: "usr_owner".into(),
                actor_label: None,
                payload: serde_json::json!({"messageId":"m","role":"user","parts":[]}),
                now: 1,
                operation_id: "context".into(),
            })
            .await
            .unwrap();
        for index in 1..=2 {
            store
                .enqueue_run_input(NewChatRunQueueItem {
                    id: format!("q{index}"),
                    org_id: "org_1".into(),
                    workspace_id: "ws_1".into(),
                    session_id: "ses_1".into(),
                    requested_by_user_id: "usr_owner".into(),
                    payload: serde_json::json!({"messageId":"m"}),
                    now: index,
                    operation_id: format!("qop{index}"),
                })
                .await
                .unwrap();
        }
        let lease = NewChatRunLease {
            id: "l1".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            run_id: "r1".into(),
            holder_user_id: "usr_owner".into(),
            holder_device_id: "d1".into(),
            token_hash: "secret".into(),
            token_expires_at: 100,
            heartbeat_expires_at: 100,
            now: 3,
            operation_id: "claim1".into(),
        };
        assert!(matches!(
            store.claim_run_queue(lease.clone(), "q2", false).await,
            Err(StoreError::Conflict(_))
        ));
        let (claimed, item) = store
            .claim_run_queue(lease.clone(), "q1", false)
            .await
            .unwrap();
        assert_eq!(item.status, "claimed");
        assert_eq!(item.payload["contextSequence"], 1);
        assert_eq!(
            store
                .claim_run_queue(lease.clone(), "q1", false)
                .await
                .unwrap()
                .0,
            claimed
        );
        let mut next = lease.clone();
        next.id = "l2".into();
        next.run_id = "r2".into();
        next.operation_id = "claim2".into();
        next.now = 101;
        next.token_expires_at = 200;
        next.heartbeat_expires_at = 200;
        assert!(matches!(
            store.claim_run_queue(next.clone(), "q2", false).await,
            Err(StoreError::Conflict(_))
        ));
        store.claim_run_queue(next, "q2", true).await.unwrap();
        assert!(store
            .validate_run_token("org_1", "ses_1", "r1", "secret", 102)
            .await
            .is_err());
        assert!(store
            .append_session_run_event(
                NewSessionEvent {
                    tool_detail_revision: None,
                    id: "late".into(),
                    org_id: "org_1".into(),
                    workspace_id: "ws_1".into(),
                    session_id: "ses_1".into(),
                    kind: "message.created".into(),
                    actor_kind: "agent".into(),
                    actor_id: "run:r1".into(),
                    actor_label: None,
                    payload: serde_json::json!({}),
                    now: 102,
                    operation_id: "late".into()
                },
                "r1",
                "secret"
            )
            .await
            .is_err());
        assert!(store
            .list_run_queue("org_1", "ses_1")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn run_token_is_bound_and_concurrent_input_is_ordered() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        store
            .acquire_run_lease(NewChatRunLease {
                id: "lease_1".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                run_id: "run_1".into(),
                holder_user_id: "usr_owner".into(),
                holder_device_id: "dev_1".into(),
                token_hash: "token_hash".into(),
                token_expires_at: 100,
                heartbeat_expires_at: 100,
                now: 2,
                operation_id: "lease_op".into(),
            })
            .await
            .unwrap();
        assert!(store
            .validate_run_token("org_1", "ses_1", "run_1", "token_hash", 3)
            .await
            .is_ok());
        assert!(store
            .validate_run_token("org_1", "ses_1", "run_other", "token_hash", 3)
            .await
            .is_err());
        for index in 0..2 {
            store
                .enqueue_run_input(NewChatRunQueueItem {
                    id: format!("queue_{index}"),
                    org_id: "org_1".into(),
                    workspace_id: "ws_1".into(),
                    session_id: "ses_1".into(),
                    requested_by_user_id: "usr_owner".into(),
                    payload: serde_json::json!({"text":index}),
                    now: 3 + index,
                    operation_id: format!("queue_op_{index}"),
                })
                .await
                .unwrap();
        }
        assert_eq!(
            store
                .list_run_queue("org_1", "ses_1")
                .await
                .unwrap()
                .iter()
                .map(|item| item.position)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
    }

    #[tokio::test]
    async fn a_session_keeps_an_owner_and_removal_fails_their_active_lease() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        assert!(matches!(
            store.remove_member("org_1", "ses_1", "usr_owner", "usr_owner", 2).await,
            Err(StoreError::Conflict(_))
        ));
        store
            .put_member(
                "org_1",
                "ses_1",
                "ws_1",
                "usr_next",
                SessionRole::Owner,
                true,
                false,
                "usr_owner",
                2,
            )
            .await
            .unwrap();
        store
            .acquire_run_lease(NewChatRunLease {
                id: "lease_1".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                run_id: "run_1".into(),
                holder_user_id: "usr_owner".into(),
                holder_device_id: "dev_1".into(),
                token_hash: "hash".into(),
                token_expires_at: 100,
                heartbeat_expires_at: 50,
                now: 3,
                operation_id: "lease-op".into(),
            })
            .await
            .unwrap();
        store
            .remove_member("org_1", "ses_1", "usr_owner", "usr_owner", 4)
            .await
            .unwrap();
        assert!(store
            .acquire_run_lease(NewChatRunLease {
                id: "lease_2".into(),
                org_id: "org_1".into(),
                workspace_id: "ws_1".into(),
                session_id: "ses_1".into(),
                run_id: "run_2".into(),
                holder_user_id: "usr_next".into(),
                holder_device_id: "dev_2".into(),
                token_hash: "hash2".into(),
                token_expires_at: 100,
                heartbeat_expires_at: 50,
                now: 5,
                operation_id: "lease-op-2".into()
            })
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn break_glass_is_user_bound_expiring_and_idempotent() {
        let store = fixture_store();
        store.create_session(session("op_1")).await.unwrap();
        let first_input = || NewBreakGlassGrant {
            id: "grant_1".into(),
            org_id: "org_1".into(),
            workspace_id: "ws_1".into(),
            session_id: "ses_1".into(),
            granted_to_user_id: "admin".into(),
            reason: "incident response".into(),
            expires_at: 100,
            created_at: 2,
            operation_id: "grant-op".into(),
        };
        let input = first_input();
        let audit = |id: &str, action: &str| crate::store::AuthorizationAuditEvent {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: Some("ws_1".into()),
            actor_user_id: "admin".into(),
            target_user_id: None,
            invitation_id: None,
            action: action.into(),
            old_role: None,
            new_role: None,
            reason: "incident response".into(),
            request_id: format!("req-{id}"),
            grant_id: None,
            source: serde_json::json!({ "resourceType": "chat_session", "resourceId": "ses_1" }),
            created_at: 2,
        };
        let audit_rows = |store: &InMemoryChatStore| {
            store.tables.read().authorization_audit.iter().filter(|event| event.action.starts_with("session.breakGlass")).count()
        };
        let first = store.create_break_glass_grant(input.clone(), audit("aud_1", "session.breakGlassRead")).await.unwrap();
        let retry = store.create_break_glass_grant(input, audit("aud_2", "session.breakGlassRead")).await.unwrap();
        assert_eq!(first, retry);
        // The grant and its audit row land together; a replay adds neither.
        assert_eq!(audit_rows(&store), 1);
        assert!(store
            .valid_break_glass_grant("org_1", "ses_1", "grant_1", "admin", 99)
            .await
            .is_ok());
        assert!(store
            .valid_break_glass_grant("org_1", "ses_1", "grant_1", "other", 99)
            .await
            .is_err());
        assert!(store
            .valid_break_glass_grant("org_1", "ses_1", "grant_1", "admin", 100)
            .await
            .is_err());

        // Revoked early: the read stops at once, the revocation is audited
        // once, and repeating it changes nothing.
        let mut second = NewBreakGlassGrant { id: "grant_2".into(), operation_id: "grant-op-2".into(), created_at: 3, ..first_input() };
        second.expires_at = 1_000;
        store.create_break_glass_grant(second, audit("aud_3", "session.breakGlassRead")).await.unwrap();
        assert_eq!(store.list_break_glass_grants("org_1", "ses_1").await.unwrap().iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), vec!["grant_2", "grant_1"]);
        let revoked = store.revoke_break_glass_grant("org_1", "ses_1", "grant_2", 50, audit("aud_4", "session.breakGlassRevoked")).await.unwrap();
        assert_eq!(revoked.revoked_at, Some(50));
        assert!(store.valid_break_glass_grant("org_1", "ses_1", "grant_2", "admin", 51).await.is_err());
        let again = store.revoke_break_glass_grant("org_1", "ses_1", "grant_2", 60, audit("aud_5", "session.breakGlassRevoked")).await.unwrap();
        assert_eq!(again.revoked_at, Some(50));
        // An expired grant is not revoked after the fact.
        let expired = store.revoke_break_glass_grant("org_1", "ses_1", "grant_1", 500, audit("aud_6", "session.breakGlassRevoked")).await.unwrap();
        assert_eq!(expired.revoked_at, None);
        assert_eq!(audit_rows(&store), 3);
        assert!(matches!(
            store.revoke_break_glass_grant("org_1", "ses_other", "grant_2", 60, audit("aud_7", "x")).await,
            Err(StoreError::NotFound)
        ));
    }
}
