use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt, TryStreamExt};
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, Mutex, OwnedMappedMutexGuard, OwnedMutexGuard};
use uuid::Uuid;

use crate::api::AppState;
use crate::auth::{authorize_workspace, verify_grant};
use crate::chat::{
    authorize_session_action, SessionAction, SessionEvent, SessionRole, SessionStatus,
};
use crate::chat_store::{
    shared_attachment_ids, ChatAttachment, ChatSessionInvite, MemberChange, NewBreakGlassGrant, NewChatApprovalRequest,
    NewChatAttachment, NewChatRunLease, NewChatRunQueueItem, NewChatSessionInvite, NewSessionEvent,
    NewSharedSession, PersonEvent, RunWrite,
};
use crate::object_layer::{parse_byte_range, ObjectError, ObjectPurpose, ObjectRecord, ObjectStatus, StreamWrite};
use crate::peers::{PeerLink, PeerMessage};
use crate::socket_hub::Channels;
use crate::store::{AuthorizationAuditEvent, StoreError};
use crate::stream_tickets::{Revocation, StreamTicket, TicketBook, TicketError, TicketHolder, TicketStore};
use cognia_tenant_auth::{OrgRole, WorkspaceCapability};
#[cfg(test)]
use cognia_tenant_auth::WorkspaceRole;

const SOCKET_TICKET_TTL_MS: i64 = 30_000;
const LEASE_TOKEN_TTL_MS: i64 = 5 * 60_000;
const LEASE_HEARTBEAT_TTL_MS: i64 = 90_000;
const ATTACHMENT_TICKET_TTL_MS: i64 = 60_000;
/// The attachment size cap unless the deployment sets `COLLAB_ATTACHMENT_MAX_BYTES`.
pub const DEFAULT_ATTACHMENT_MAX_BYTES: i64 = 52_428_800;
/// JSON bodies on the shared-chat routes (messages may carry inline data).
/// Attachment bytes stream and are bounded by the attachment cap instead.
const MAX_CHAT_JSON_BODY_BYTES: usize = 52_428_800;
/// Most shared attachments one message may name.
const MAX_MESSAGE_ATTACHMENTS: usize = 100;
/// The most messages one import request carries. They share the body limit of
/// every chat request, so long ones take more requests.
const MAX_IMPORT_EVENTS: usize = 100;
/// An attachment found unavailable is checked again at most this often.
const UNAVAILABLE_RECHECK_MS: i64 = 10 * 60_000;
const SHARED_CHAT_PROTOCOL_VERSION: u32 = crate::admission::COLLAB_PROTOCOL_VERSION;
const MAX_LIVE_BODY_BYTES: usize = 256 * 1024;
const TRANSCRIPT_LIVE_MAX_BYTES: usize = 200 * 1024;
const TRANSCRIPT_LIVE_MAX_ID: usize = 256;
type LiveFrame = serde_json::Value;

const MAX_PENDING_TICKETS: usize = 8_192;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SocketTicket {
    org_id: String,
    session_id: String,
    user_id: String,
    expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum AttachmentTicketAction {
    Upload,
    Download,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AttachmentTicket {
    org_id: String,
    session_id: String,
    attachment_id: String,
    user_id: String,
    action: AttachmentTicketAction,
    expires_at: i64,
}

impl StreamTicket for SocketTicket {
    fn holder(&self) -> TicketHolder<'_> {
        TicketHolder {
            org_id: &self.org_id,
            user_id: &self.user_id,
            workspace_id: None,
            session_id: Some(&self.session_id),
        }
    }

    fn expires_at(&self) -> i64 {
        self.expires_at
    }
}

impl StreamTicket for AttachmentTicket {
    fn holder(&self) -> TicketHolder<'_> {
        TicketHolder {
            org_id: &self.org_id,
            user_id: &self.user_id,
            workspace_id: None,
            session_id: Some(&self.session_id),
        }
    }

    fn expires_at(&self) -> i64 {
        self.expires_at
    }
}

type SessionRedactions = Arc<Mutex<Option<HashSet<String>>>>;
type RunMessages = HashMap<(String, String, String), (HashSet<String>, i64)>;

const SOCKET_TICKET_KIND: &str = "st_";
const ATTACHMENT_TICKET_KIND: &str = "att_";
const TICKET_KINDS: &[&str] = &[SOCKET_TICKET_KIND, ATTACHMENT_TICKET_KIND];

/// Session streams plus the tickets that open them.
pub struct ChatHub {
    channels: Channels<String, SessionEvent>,
    live_channels: Channels<String, LiveFrame>,
    run_messages: SyncMutex<RunMessages>,
    redacted: SyncMutex<HashMap<(String, String), SessionRedactions>>,
    tickets: TicketBook<SocketTicket>,
    attachment_tickets: TicketBook<AttachmentTicket>,
    ticket_store: Arc<dyn TicketStore>,
    peers: Arc<PeerLink>,
}

impl ChatHub {
    pub(crate) fn new(ticket_store: Arc<dyn TicketStore>, peers: Arc<PeerLink>) -> Self {
        Self {
            channels: Channels::new(256),
            live_channels: Channels::new(32),
            run_messages: SyncMutex::new(HashMap::new()),
            redacted: SyncMutex::new(HashMap::new()),
            tickets: TicketBook::new(SOCKET_TICKET_KIND, MAX_PENDING_TICKETS, ticket_store.clone()),
            attachment_tickets: TicketBook::new(ATTACHMENT_TICKET_KIND, MAX_PENDING_TICKETS, ticket_store.clone()),
            ticket_store,
            peers,
        }
    }

    /// Send a committed event to everybody in its conversation, on every
    /// server. A redaction goes through [`ChatHub::broadcast_event`].
    fn publish(&self, org_id: &str, event: SessionEvent) {
        self.peers.tell(|| PeerMessage::Chat { org_id: org_id.to_owned(), event: event.clone() });
        self.deliver_event(event);
    }

    fn deliver_event(&self, event: SessionEvent) {
        let session_id = event.session_id.clone();
        self.channels.publish(&session_id, event);
    }

    fn publish_live(&self, session_id: &str, frame: LiveFrame) {
        self.peers.tell(|| PeerMessage::Live { session_id: session_id.to_owned(), frame: frame.clone() });
        self.deliver_live(session_id, frame);
    }

    /// Send a typing frame to this server's sockets only.
    pub(crate) fn deliver_live(&self, session_id: &str, frame: LiveFrame) {
        self.live_channels.publish(&session_id.to_owned(), frame);
    }

    /// Send an event committed on another server to this server's sockets.
    pub(crate) async fn deliver(&self, org_id: &str, event: SessionEvent) {
        let held = (event.kind == "message.redacted")
            .then(|| self.redacted.lock().get(&(org_id.to_owned(), event.session_id.clone())).cloned())
            .flatten();
        let Some(held) = held else {
            // Nothing read yet: whoever asks next reads the committed rows.
            self.deliver_event(event);
            return;
        };
        let mut redacted = held.lock().await;
        if let (Some(redacted), Some(target)) = (redacted.as_mut(), redaction_target(&event)) {
            redacted.insert(target.to_owned());
        }
        self.deliver_event(event);
    }

    pub(crate) fn close_session(&self, session_id: &str) {
        let session_id = session_id.to_owned();
        self.channels.close(&session_id);
        self.live_channels.close(&session_id);
    }

    /// Events may have been missed, redactions among them.
    pub(crate) fn close_streams(&self) {
        self.redacted.lock().clear();
        self.channels.close_all();
        self.live_channels.close_all();
    }

    fn prune_idle(&self) {
        let mut sessions = self.redacted.lock();
        self.channels.prune_idle();
        self.live_channels.prune_idle();
        sessions.retain(|(_, session_id), redacted| {
            // An in-flight seed, publisher or reader must keep the shared lock.
            Arc::strong_count(redacted) > 1
                || self.channels.has_subscribers(session_id)
                || self.live_channels.has_subscribers(session_id)
        });
    }

    async fn redacted_set(
        &self,
        org_id: &str,
        session_id: &str,
        seed: impl std::future::Future<Output = Result<Vec<String>, StoreError>>,
    ) -> Result<OwnedMappedMutexGuard<Option<HashSet<String>>, HashSet<String>>, StoreError> {
        let session = {
            let mut sessions = self.redacted.lock();
            sessions
                .entry((org_id.to_owned(), session_id.to_owned()))
                .or_insert_with(|| Arc::new(Mutex::new(None)))
                .clone()
        };
        let mut redacted = session.lock_owned().await;
        if redacted.is_none() {
            *redacted = Some(seed.await?.into_iter().collect());
        }
        Ok(OwnedMutexGuard::map(redacted, |redacted| {
            redacted
                .as_mut()
                .expect("redactions were seeded under this lock")
        }))
    }

    /// Read the same session tombstones used by stored-event and live egress.
    pub async fn redacted_snapshot(
        &self,
        store: &dyn crate::chat_store::ChatStore,
        org_id: &str,
        session_id: &str,
    ) -> Result<HashSet<String>, StoreError> {
        Ok(self
            .redacted_set(
                org_id,
                session_id,
                store.redacted_message_ids(org_id, session_id),
            )
            .await?
            .clone())
    }

    async fn project_stream_event(
        &self,
        store: &dyn crate::chat_store::ChatStore,
        org_id: &str,
        event: SessionEvent,
    ) -> Result<SessionEvent, StoreError> {
        let redacted = self
            .redacted_set(
                org_id,
                &event.session_id,
                store.redacted_message_ids(org_id, &event.session_id),
            )
            .await?;
        Ok(project_redacted_event(event, &redacted))
    }

    async fn broadcast_event(
        &self,
        store: &dyn crate::chat_store::ChatStore,
        org_id: &str,
        event: SessionEvent,
    ) -> Result<(), StoreError> {
        if event.kind == "message.redacted" {
            let mut redacted = self
                .redacted_set(
                    org_id,
                    &event.session_id,
                    store.redacted_message_ids(org_id, &event.session_id),
                )
                .await?;
            if let Some(target) = redaction_target(&event) {
                redacted.insert(target.to_owned());
            }
            // Egress takes this same lock, even if the redaction is still queued.
            self.publish(org_id, event);
            drop(redacted);
            self.prune_idle();
        } else {
            self.publish(org_id, event);
        }
        Ok(())
    }

    async fn issue_ticket(&self, ticket: SocketTicket) -> Result<String, ChatFailure> {
        // Expiry is assigned by this service, so it also captures issuance time.
        let now = ticket.expires_at.saturating_sub(SOCKET_TICKET_TTL_MS);
        self.tickets.issue(&ticket, now).await.map_err(ticket_failure)
    }

    async fn consume_ticket(&self, org_id: &str, value: &str, now: i64) -> Result<Option<SocketTicket>, ChatFailure> {
        self.tickets.consume(org_id, value, now).await.map_err(ChatFailure::Store)
    }

    async fn issue_attachment_ticket(&self, ticket: AttachmentTicket) -> Result<String, ChatFailure> {
        let now = ticket.expires_at.saturating_sub(ATTACHMENT_TICKET_TTL_MS);
        self.attachment_tickets.issue(&ticket, now).await.map_err(ticket_failure)
    }

    /// A ticket for the other action is refused and spent all the same.
    async fn consume_attachment_ticket(
        &self,
        org_id: &str,
        value: &str,
        action: AttachmentTicketAction,
        now: i64,
    ) -> Result<Option<AttachmentTicket>, ChatFailure> {
        let ticket = self.attachment_tickets.consume(org_id, value, now).await.map_err(ChatFailure::Store)?;
        Ok(ticket.filter(|ticket| ticket.action == action))
    }

    /// Drop somebody's tickets for these conversations.
    pub(crate) async fn revoke_user_tickets(&self, org_id: &str, session_ids: &[String], user_id: &str) {
        if session_ids.is_empty() {
            return;
        }
        crate::stream_tickets::revoke(
            self.ticket_store.as_ref(), org_id, TICKET_KINDS, Revocation::SessionMember { user_id, session_ids },
        ).await;
    }

    async fn revoke_session_tickets(&self, org_id: &str, session_id: &str) {
        crate::stream_tickets::revoke(
            self.ticket_store.as_ref(), org_id, TICKET_KINDS, Revocation::Session { session_id },
        ).await;
    }
}

fn redaction_target(event: &SessionEvent) -> Option<&str> {
    event.payload.get("targetMessageId").and_then(serde_json::Value::as_str)
}

fn ticket_failure(error: TicketError) -> ChatFailure {
    match error {
        TicketError::Capacity => ChatFailure::TicketCapacity,
        TicketError::Store(error) => ChatFailure::Store(error),
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/orgs/{org_id}/workspaces/{workspace_id}/chat-sessions",
            get(list_sessions).post(create_session),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}",
            get(get_session).patch(patch_session).delete(delete_session),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/members",
            get(list_members).post(put_member),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/members/{user_id}",
            patch(patch_member).delete(remove_member),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/invites",
            get(list_invites).post(create_invite),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/invites/{invite_id}",
            delete(revoke_invite),
        )
        .route("/v1/orgs/{org_id}/chat-invites/accept", post(accept_invite))
        .route(
            "/v1/orgs/{org_id}/chat-invites/{invite_id}/accept",
            post(accept_targeted_invite),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/export-authorization",
            get(authorize_export),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/events",
            get(list_events).post(append_event),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/import",
            post(import_events),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/audit",
            get(list_session_audit),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/break-glass",
            post(create_break_glass).get(list_break_glass),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/break-glass/{grant_id}/events",
            get(list_break_glass_events),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/break-glass/{grant_id}/revoke",
            post(revoke_break_glass),
        )
        .route(
            "/v1/orgs/{org_id}/ownerless-chat-sessions",
            get(list_ownerless_sessions),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/ownership/reclaim",
            post(reclaim_session_ownership),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/stream-tickets",
            post(create_stream_ticket),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/stream",
            get(stream_events),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/run-leases",
            get(get_active_run_lease).post(acquire_run_lease),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/run-leases/{lease_id}/heartbeat",
            post(heartbeat_run_lease),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/run-leases/{lease_id}",
            delete(release_run_lease),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/approvals",
            get(list_approvals).post(create_approval),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/approvals/{approval_id}",
            patch(resolve_approval),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/queue",
            get(list_run_queue).post(enqueue_run_input),
        )
        .route("/v1/orgs/{org_id}/chat-sessions/{session_id}/queue/claim", post(claim_run_queue))
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/queue/{item_id}",
            delete(cancel_run_queue_item),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/steer",
            post(steer_run),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/runs/{run_id}/live",
            post(post_run_live).layer(DefaultBodyLimit::max(MAX_LIVE_BODY_BYTES)),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/runs/{run_id}/events",
            post(append_run_event),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/attachments",
            post(create_attachment),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/attachments/{attachment_id}/commit",
            post(commit_attachment),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/attachments/{attachment_id}/upload-ticket",
            post(create_attachment_upload_ticket),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/attachments/{attachment_id}/download-ticket",
            post(create_attachment_download_ticket),
        )
        .route(
            "/v1/orgs/{org_id}/chat-sessions/{session_id}/attachments/{attachment_id}",
            delete(delete_attachment),
        )
        .route(
            "/v1/orgs/{org_id}/chat-attachment-objects/{attachment_id}",
            put(upload_attachment).get(download_attachment),
        )
        .layer(DefaultBodyLimit::max(MAX_CHAT_JSON_BODY_BYTES))
}

#[derive(Debug)]
pub(crate) enum ChatFailure {
    Unauthorized,
    ProtocolUpgrade,
    Forbidden,
    Hidden,
    Gone,
    BadRequest(String),
    ObjectStore,
    /// A published message names an attachment whose bytes cannot be
    /// verified; readers show a placeholder.
    AttachmentUnavailable,
    PayloadTooLarge(i64),
    RangeNotSatisfiable(i64),
    TicketCapacity,
    Store(StoreError),
}

impl From<ObjectError> for ChatFailure {
    fn from(error: ObjectError) -> Self {
        match error {
            ObjectError::NotFound => Self::Hidden,
            ObjectError::BadRequest(message) | ObjectError::Mismatch(message) => Self::BadRequest(message),
            ObjectError::TooLarge(limit) => Self::PayloadTooLarge(limit),
            ObjectError::RangeNotSatisfiable { byte_length } => Self::RangeNotSatisfiable(byte_length),
            ObjectError::Storage(error) => {
                tracing::error!(error = %format!("{error:#}"), "object storage failure");
                Self::ObjectStore
            }
            ObjectError::Store(error) => Self::Store(error),
        }
    }
}

impl IntoResponse for ChatFailure {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::TicketCapacity => (
                StatusCode::TOO_MANY_REQUESTS,
                serde_json::json!({"error":"too many pending tickets"}),
            ),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                serde_json::json!({"error":"unauthorized"}),
            ),
            Self::ProtocolUpgrade => (
                StatusCode::UPGRADE_REQUIRED,
                serde_json::json!({
                    "error":"shared chat protocol upgrade required",
                    "minimumProtocolVersion":SHARED_CHAT_PROTOCOL_VERSION
                }),
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                serde_json::json!({"error":"forbidden"}),
            ),
            Self::Hidden => (
                StatusCode::NOT_FOUND,
                serde_json::json!({"error":"not found"}),
            ),
            Self::Gone => (
                StatusCode::GONE,
                serde_json::json!({"error":"expired or revoked"}),
            ),
            Self::BadRequest(error) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                serde_json::json!({"error":error}),
            ),
            Self::ObjectStore => (
                StatusCode::INTERNAL_SERVER_ERROR,
                serde_json::json!({"error":"attachment storage unavailable"}),
            ),
            Self::AttachmentUnavailable => (
                StatusCode::GONE,
                serde_json::json!({"error":"attachment unavailable","reason":"attachment_unavailable"}),
            ),
            Self::PayloadTooLarge(limit) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                serde_json::json!({"error":"payload too large","maxBytes":limit}),
            ),
            Self::RangeNotSatisfiable(byte_length) => {
                let mut response = (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    Json(serde_json::json!({"error":"range not satisfiable"})),
                )
                    .into_response();
                if let Ok(value) = HeaderValue::from_str(&format!("bytes */{byte_length}")) {
                    response.headers_mut().insert(header::CONTENT_RANGE, value);
                }
                return response;
            }
            Self::Store(StoreError::NotFound) => (
                StatusCode::NOT_FOUND,
                serde_json::json!({"error":"not found"}),
            ),
            Self::Store(StoreError::Conflict(authoritative)) => (
                StatusCode::CONFLICT,
                serde_json::json!({"error":"conflict","authoritative":authoritative}),
            ),
            Self::Store(StoreError::InvitationUnavailable) => (
                StatusCode::GONE,
                serde_json::json!({"error":"expired or revoked"}),
            ),
            Self::Store(StoreError::FeatureUnavailable(decision)) => return crate::admission::response(decision),
            Self::Store(StoreError::Refused(reason)) => return crate::api::refused_response(reason),
            Self::Store(StoreError::Policy(reason)) => (
                StatusCode::FORBIDDEN,
                serde_json::json!({"error":"forbidden","reason":reason}),
            ),
            Self::Store(error) => {
                tracing::error!(error=%error, "shared chat storage failure");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({"error":"storage unavailable"}),
                )
            }
        };
        let mut response = (status, Json(body)).into_response();
        if status == StatusCode::NOT_FOUND {
            response.headers_mut().insert("cache-control", "private, no-store".parse().expect("static header"));
        }
        response
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
}

/// Legacy 426 floor: RFC 9110 §15.5.22 describes protocol upgrades; plan
/// A18 records this version-header use as a known wire-compatibility deviation.
pub(crate) fn require_shared_chat_protocol(headers: &HeaderMap) -> Result<(), ChatFailure> {
    let protocol_version = headers
        .get("x-cognia-collab-protocol")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or_default();
    if protocol_version < SHARED_CHAT_PROTOCOL_VERSION {
        return Err(ChatFailure::ProtocolUpgrade);
    }
    Ok(())
}

pub(crate) async fn claims(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
) -> Result<cognia_tenant_auth::grant::GrantClaims, ChatFailure> {
    require_shared_chat_protocol(headers)?;
    verify_grant(&state.signer, bearer(headers), org_id)
        .await
        .map_err(|_| ChatFailure::Unauthorized)
}

pub(crate) async fn visible(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    session_id: &str,
    action: SessionAction,
) -> Result<(crate::chat::SharedSession, crate::chat::SessionMembership), ChatFailure> {
    let claims = claims(state, headers, org_id).await?;
    let pair = state
        .chat_store
        .visible_session(org_id, session_id, claims.user_id.as_str())
        .await
        .map_err(ChatFailure::Store)?
        // A workspace-scoped grant does not reach a session in another
        // workspace: hidden, exactly as if the caller were no member of it.
        .filter(|(session, _)| crate::auth::grant_covers(&claims, Some(&session.workspace_id)));
    let decision = authorize_session_action(
        pair.as_ref().map(|(_, membership)| membership),
        action,
        pair.as_ref()
            .map_or(0, |(session, _)| session.policy_revision),
    );
    state
        .store
        .append_authorization_audit(AuthorizationAuditEvent {
            id: format!("aud_{}", Uuid::new_v4().simple()),
            org_id: org_id.to_owned(),
            workspace_id: pair
                .as_ref()
                .map(|(session, _)| session.workspace_id.clone()),
            actor_user_id: claims.user_id.to_string(),
            target_user_id: None,
            invitation_id: None,
            action: action.as_str().to_owned(),
            old_role: None,
            new_role: None,
            reason: decision.reason.to_owned(),
            request_id: headers
                .get("x-request-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("req_{}", Uuid::new_v4().simple())),
            grant_id: Some(claims.grant_id.to_string()),
            source: serde_json::json!({
                "resourceType": "chat_session",
                "resourceId": session_id,
                "policyRevision": decision.policy_revision,
                "allowed": decision.allowed,
            }),
            created_at: (state.now)(),
        })
        .await
        .map_err(ChatFailure::Store)?;
    if pair.is_none() || !decision.allowed {
        state.chat_metrics.authorization_denied();
    }
    let pair = pair.ok_or(ChatFailure::Hidden)?;
    if !decision.allowed {
        return Err(ChatFailure::Forbidden);
    }
    Ok(pair)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateSessionBody {
    title: String,
    #[serde(default)]
    importing: bool,
    operation_id: String,
}

async fn create_session(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateSessionBody>,
) -> Result<(StatusCode, Json<crate::chat::SharedSession>), ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    authorize_workspace(
        state.store.as_ref(),
        &grant,
        &workspace_id,
        WorkspaceCapability::Write,
    )
    .await
    .map_err(|_| ChatFailure::Forbidden)?;
    if body.title.trim().is_empty() {
        return Err(ChatFailure::BadRequest("title must not be blank".into()));
    }
    let session = state
        .chat_store
        .create_session(NewSharedSession {
            id: format!("ses_{}", Uuid::new_v4().simple()),
            org_id,
            workspace_id,
            title: body.title.trim().to_owned(),
            status: if body.importing {
                SessionStatus::Importing
            } else {
                SessionStatus::Active
            },
            // Shared workspace chat rooms are always WorkspaceShared; callers
            // cannot spoof MemberPrivate on a shared room to block org break-glass.
            isolation_scope: crate::chat::SessionIsolationScope::WorkspaceShared,
            created_by_user_id: grant.user_id.to_string(),
            now: (state.now)(),
            operation_id: body.operation_id,
        })
        .await
        .map_err(ChatFailure::Store)?;
    Ok((StatusCode::CREATED, Json(session)))
}

/// One row of the session listing. `last_sequence` is what lets a client that
/// already holds the room skip its event page: nothing newer than what it has.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedSession {
    #[serde(flatten)]
    session: crate::chat::SharedSession,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_sequence: Option<i64>,
}

async fn list_sessions(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<ListedSession>>, ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    authorize_workspace(
        state.store.as_ref(),
        &grant,
        &workspace_id,
        WorkspaceCapability::Read,
    )
    .await
    .map_err(|_| ChatFailure::Forbidden)?;
    let sessions = state
        .chat_store
        .list_sessions(&org_id, grant.user_id.as_str(), Some(&workspace_id))
        .await
        .map_err(ChatFailure::Store)?;
    // Read after the rows, so a message posted in between makes the sequence
    // newer than the row and the client reads the room, never the reverse.
    let ids: Vec<String> = sessions.iter().map(|session| session.id.clone()).collect();
    let sequences = state
        .chat_store
        .session_last_sequences(&org_id, &ids)
        .await
        .map_err(ChatFailure::Store)?;
    Ok(Json(
        sessions
            .into_iter()
            .map(|session| ListedSession {
                last_sequence: sequences.get(&session.id).copied(),
                session,
            })
            .collect(),
    ))
}
async fn get_session(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<crate::chat::SharedSession>, ChatFailure> {
    Ok(Json(
        visible(&state, &headers, &org_id, &session_id, SessionAction::Read)
            .await?
            .0,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportAuthorizationQuery {
    /// `transcript` (the default), or how the files would be shared
    /// (ADR-0222): `files`, `files-live` or `files-credentials`.
    scope: Option<String>,
}

/// How a conversation's files would leave it. Each way has its own switch in
/// the org's file-sharing policy.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FileShareScope {
    /// Copied into a public share link.
    Snapshot,
    /// Served live to the conversation's own members.
    Live,
    /// Served live to whoever holds a network-drive credential.
    Credentials,
}

impl FileShareScope {
    fn allowed_by(self, settings: &crate::file_sharing::FileSharingSettings) -> bool {
        match self {
            Self::Snapshot => settings.allow_public_snapshots,
            Self::Live => settings.allow_live_grants,
            Self::Credentials => settings.allow_live_grants && settings.allow_protocol_credentials,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Snapshot => "files",
            Self::Live => "files-live",
            Self::Credentials => "files-credentials",
        }
    }
}

/// May the caller take a copy of this conversation out of the org right now?
/// Never cached: membership and policy are read on every call.
///
/// The `files` scopes ask about sharing the conversation's files, which needs
/// `files.share` and an org file-sharing policy that allows that way of
/// sharing them ([`FileShareScope`]); the answer then names the policy
/// revision it was decided under.
async fn authorize_export(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    Query(query): Query<ExportAuthorizationQuery>,
    headers: HeaderMap,
) -> Result<Response, ChatFailure> {
    let files = match query.scope.as_deref() {
        None | Some("transcript") => None,
        Some("files") => Some(FileShareScope::Snapshot),
        Some("files-live") => Some(FileShareScope::Live),
        Some("files-credentials") => Some(FileShareScope::Credentials),
        Some(other) => {
            return Err(ChatFailure::BadRequest(format!(
                "unknown export scope {other:?}"
            )))
        }
    };
    let Some(scope) = files else {
        visible(
            &state,
            &headers,
            &org_id,
            &session_id,
            SessionAction::Export,
        )
        .await?;
        return Ok(([("cache-control", "no-store")], StatusCode::NO_CONTENT).into_response());
    };
    let (session, _) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::FilesShare,
    )
    .await?;
    let policy = crate::file_sharing::effective_policy(state.file_sharing_store.as_ref(), &org_id)
        .await
        .map_err(ChatFailure::Store)?;
    if !scope.allowed_by(&policy.settings) {
        let claims = claims(&state, &headers, &org_id).await?;
        state
            .store
            .append_authorization_audit(AuthorizationAuditEvent {
                id: format!("aud_{}", Uuid::new_v4().simple()),
                org_id: org_id.clone(),
                workspace_id: Some(session.workspace_id.clone()),
                actor_user_id: claims.user_id.to_string(),
                target_user_id: None,
                invitation_id: None,
                action: SessionAction::FilesShare.as_str().to_owned(),
                old_role: None,
                new_role: None,
                reason: "org_file_sharing_policy".into(),
                request_id: headers
                    .get("x-request-id")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("req_{}", Uuid::new_v4().simple())),
                grant_id: Some(claims.grant_id.to_string()),
                source: serde_json::json!({
                    "resourceType": "chat_session",
                    "resourceId": session_id,
                    "scope": scope.as_str(),
                    "policyRevision": policy.revision,
                    "allowed": false,
                }),
                created_at: (state.now)(),
            })
            .await
            .map_err(ChatFailure::Store)?;
        state.chat_metrics.authorization_denied();
        return Err(ChatFailure::Store(StoreError::Policy(
            "org_file_sharing_policy".into(),
        )));
    }
    Ok((
        [
            ("cache-control", "no-store".to_owned()),
            ("x-cognia-file-policy-revision", policy.revision.to_string()),
        ],
        StatusCode::NO_CONTENT,
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchSessionBody {
    tool_detail: Option<crate::chat::ToolDetail>,
    /// A room-settings change travels on its own (ADR-0177): it
    /// bumps `room_settings_revision`, not `policy_revision`.
    reply_mode: Option<crate::chat::RoomReplyMode>,
    room_instructions: Option<String>,
    title: Option<String>,
    status: Option<SessionStatus>,
    operation_id: String,
    base_revision: i64,
}

async fn patch_session(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<PatchSessionBody>,
) -> Result<Json<crate::chat::SharedSession>, ChatFailure> {
    let (before, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageSettings,
    )
    .await?;
    if body.reply_mode.is_some() || body.room_instructions.is_some() {
        if body.title.is_some() || body.status.is_some() || body.tool_detail.is_some() {
            return Err(ChatFailure::BadRequest(
                "room settings change on their own".into(),
            ));
        }
        let instructions = body.room_instructions.as_deref().map(str::trim);
        if instructions
            .is_some_and(|text| text.chars().count() > crate::chat::MAX_ROOM_INSTRUCTIONS_CHARS)
        {
            return Err(ChatFailure::BadRequest(
                "room instructions are too long".into(),
            ));
        }
        let updated = state
            .chat_store
            .patch_room_settings(
                &org_id,
                &session_id,
                body.reply_mode,
                instructions,
                &member.user_id,
                &body.operation_id,
                body.base_revision,
                (state.now)(),
            )
            .await
            .map_err(ChatFailure::Store)?;
        if updated.room_settings_revision != before.room_settings_revision {
            state.chat_hub.publish(&org_id, session_updated_event(
                &session_id,
                &member.user_id,
                updated.room_settings_revision,
                (state.now)(),
            ));
        }
        return Ok(Json(updated));
    }
    if body
        .title
        .as_deref()
        .is_some_and(|title| title.trim().is_empty())
    {
        return Err(ChatFailure::BadRequest("title must not be blank".into()));
    }
    let updated = state
        .chat_store
        .patch_session(
            &org_id,
            &session_id,
            body.title.as_deref().map(str::trim),
            body.status,
            body.tool_detail
                .map(|detail| (detail, member.user_id.as_str())),
            &body.operation_id,
            body.base_revision,
            (state.now)(),
        )
        .await
        .map_err(ChatFailure::Store)?;
    if updated.policy_revision != before.policy_revision {
        state.chat_hub.publish(&org_id, policy_event(
            &session_id,
            &member.user_id,
            (state.now)(),
        ));
    }
    Ok(Json(updated))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteSessionQuery {
    operation_id: String,
    base_revision: i64,
}

async fn delete_session(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    Query(query): Query<DeleteSessionQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, ChatFailure> {
    visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::Delete,
    )
    .await?;
    state
        .chat_store
        .patch_session(
            &org_id,
            &session_id,
            None,
            Some(SessionStatus::Deleting),
            None,
            &query.operation_id,
            query.base_revision,
            (state.now)(),
        )
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.revoke_session_tickets(&org_id, &session_id).await;
    state.chat_hub.publish(&org_id, policy_event(
        &session_id,
        "session-deleting",
        (state.now)(),
    ));
    tokio::spawn(async move {
        // Every byte goes through the reclaim queue, so a failure here never
        // loses track of an object: the reaper finishes what this does not.
        let attachments = match state
            .chat_store
            .list_session_attachments(&org_id, &session_id)
            .await
        {
            Ok(attachments) => attachments,
            Err(error) => {
                tracing::error!(%org_id, %session_id, %error, "shared chat deletion could not list attachments");
                return;
            }
        };
        // Bytes from before the object layer have no object row to cascade.
        let legacy: Vec<String> = attachments
            .iter()
            .filter(|attachment| attachment.object_id.is_none() && attachment.status != "deleted")
            .map(|attachment| attachment.object_key.clone())
            .collect();
        if let Err(error) = state.objects.release_keys(&org_id, &legacy).await {
            tracing::error!(%org_id, %session_id, %error, "shared chat deletion could not queue attachment bytes");
            return;
        }
        // The live-file requests' bytes (ADR-0222 §6) go with the conversation.
        let request_objects = match state
            .session_files_store
            .session_object_keys(&org_id, &session_id)
            .await
        {
            Ok(keys) => keys,
            Err(error) => {
                tracing::error!(%org_id, %session_id, %error, "shared chat deletion could not list file request objects");
                return;
            }
        };
        if let Err(error) = state.objects.release_keys(&org_id, &request_objects).await {
            tracing::error!(%org_id, %session_id, %error, "shared chat deletion could not queue file request bytes");
            return;
        }
        state.session_files_hub.forget(&session_id);
        // Deleting the conversation deletes its attachments, and with them
        // their objects; their keys join the reclaim queue.
        if let Err(error) = state
            .chat_store
            .delete_session_data(&org_id, &session_id)
            .await
        {
            tracing::error!(%org_id, %session_id, %error, "shared chat content deletion failed");
            return;
        }
        let keys: Vec<String> = attachments
            .iter()
            .filter(|attachment| attachment.object_id.is_some())
            .map(|attachment| attachment.object_key.clone())
            .collect();
        state.objects.reclaim_keys_now(&keys).await;
    });
    Ok(StatusCode::ACCEPTED)
}

async fn list_members(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::chat::SessionMembership>>, ChatFailure> {
    visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    Ok(Json(
        state
            .chat_store
            .list_members(&org_id, &session_id)
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutMemberBody {
    user_id: String,
    role: SessionRole,
    #[serde(default)]
    approver: bool,
    #[serde(default)]
    guest: bool,
}

async fn enforce_member_role_ceiling(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
    role: SessionRole,
    guest: bool,
) -> Result<(), ChatFailure> {
    if guest {
        return if matches!(role, SessionRole::Viewer | SessionRole::Member) {
            Ok(())
        } else {
            Err(ChatFailure::Forbidden)
        };
    }
    let standing = state
        .store
        .membership(org_id, user_id, Some(workspace_id))
        .await
        .map_err(ChatFailure::Store)?;
    let allowed = cognia_tenant_auth::membership::resolve_workspace_access(standing.org_role, standing.workspace_role)
        .is_some_and(|standing| crate::chat::session_role_rank(role) <= crate::chat::session_role_rank(crate::chat::session_grant_role_ceiling(standing)));
    if allowed {
        Ok(())
    } else {
        Err(ChatFailure::Forbidden)
    }
}

async fn put_member(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<PutMemberBody>,
) -> Result<(StatusCode, Json<crate::chat::SessionMembership>), ChatFailure> {
    let (session, actor) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageMembers,
    )
    .await?;
    let member = state
        .chat_store
        .put_member(
            &org_id,
            &session_id,
            &session.workspace_id,
            &body.user_id,
            body.role,
            body.approver,
            body.guest,
            &actor.user_id,
            (state.now)(),
        )
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, policy_event(
        &session_id,
        &body.user_id,
        (state.now)(),
    ));
    Ok((StatusCode::CREATED, Json(member)))
}
/// Only what is sent changes. A role is changed from the one the sender saw.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchMemberBody {
    role: Option<SessionRole>,
    expected_role: Option<SessionRole>,
    approver: Option<bool>,
    guest: Option<bool>,
}

async fn patch_member(
    State(state): State<AppState>,
    Path((org_id, session_id, user_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<PatchMemberBody>,
) -> Result<Json<crate::chat::SessionMembership>, ChatFailure> {
    let (_, actor) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageMembers,
    )
    .await?;
    if body.role.is_none() && body.approver.is_none() && body.guest.is_none() {
        return Err(ChatFailure::BadRequest("name a role, approver or guest to change".into()));
    }
    if body.role.is_some() && body.expected_role.is_none() {
        return Err(ChatFailure::BadRequest("a role change names the expectedRole it replaces".into()));
    }
    let change = MemberChange {
        expected_role: body.expected_role,
        role: body.role,
        approver: body.approver,
        guest: body.guest,
    };
    let now = (state.now)();
    let member = state
        .chat_store
        .change_member(&org_id, &session_id, &user_id, change, &actor.user_id, now)
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, policy_event(&session_id, &user_id, now));
    Ok(Json(member))
}

fn member_removal_action(actor_user_id: &str, target_user_id: &str) -> SessionAction {
    if actor_user_id == target_user_id {
        SessionAction::Read
    } else {
        SessionAction::ManageMembers
    }
}

async fn remove_member(
    State(state): State<AppState>,
    Path((org_id, session_id, user_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode, ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    let action = member_removal_action(grant.user_id.as_str(), &user_id);
    let (_, actor) = visible(&state, &headers, &org_id, &session_id, action).await?;
    let existing = state
        .chat_store
        .list_members(&org_id, &session_id)
        .await
        .map_err(ChatFailure::Store)?
        .into_iter()
        .find(|member| member.user_id == user_id)
        .ok_or(ChatFailure::Hidden)?;
    if existing.role == SessionRole::Owner && actor.role != SessionRole::Owner {
        return Err(ChatFailure::Forbidden);
    }
    state
        .chat_store
        .remove_member(&org_id, &session_id, &user_id, &actor.user_id, (state.now)())
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.revoke_user_tickets(&org_id, std::slice::from_ref(&session_id), &user_id).await;
    state.chat_hub.publish(&org_id, policy_event(&session_id, &user_id, (state.now)()));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateInviteBody {
    target_user_id: Option<String>,
    role: SessionRole,
    #[serde(default)]
    approver: bool,
    #[serde(default)]
    guest: bool,
    expires_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateInviteResponse {
    invite: ChatSessionInvite,
    token: String,
}

async fn list_invites(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<ChatSessionInvite>>, ChatFailure> {
    visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageMembers,
    )
    .await?;
    Ok(Json(
        state
            .chat_store
            .list_invites(&org_id, &session_id, (state.now)())
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

async fn create_invite(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateInviteBody>,
) -> Result<(StatusCode, Json<CreateInviteResponse>), ChatFailure> {
    let (session, actor) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageMembers,
    )
    .await?;
    if session.status != SessionStatus::Active {
        return Err(ChatFailure::Forbidden);
    }
    let now = (state.now)();
    if body.expires_at <= now || body.expires_at > now + 30 * 24 * 60 * 60_000 {
        return Err(ChatFailure::BadRequest(
            "invite expiry must be within 30 days".into(),
        ));
    }
    if matches!(body.role, SessionRole::Owner)
        || (!body.guest && body.target_user_id.is_none())
        || (body.guest && (matches!(body.role, SessionRole::Maintainer) || body.approver))
    {
        return Err(ChatFailure::BadRequest(
            "invalid invitation capability or target".into(),
        ));
    }
    if let Some(target_user_id) = body.target_user_id.as_deref() {
        enforce_member_role_ceiling(
            &state,
            &org_id,
            &session.workspace_id,
            target_user_id,
            body.role,
            body.guest,
        )
        .await?;
    }
    let token = format!("cit_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let org_id_for_notice = org_id.clone();
    let workspace_for_notice = session.workspace_id.clone();
    let invite = state
        .chat_store
        .create_invite(NewChatSessionInvite {
            id: format!("inv_{}", Uuid::new_v4().simple()),
            org_id,
            workspace_id: session.workspace_id,
            session_id,
            token_hash: token_hash(&token),
            target_user_id: body.target_user_id,
            role: body.role,
            approver: body.approver,
            guest: body.guest,
            created_by_user_id: actor.user_id,
            expires_at: body.expires_at,
            now,
        })
        .await
        .map_err(ChatFailure::Store)?;
    // A targeted invite can be accepted by its target without the token
    // (`accept_targeted_invite`), so telling them is actionable.
    if let Some(target) = invite.target_user_id.as_deref() {
        crate::notifications::deliver(
            &state,
            &org_id_for_notice,
            &workspace_for_notice,
            &invite.created_by_user_id,
            vec![crate::notifications::Draft::chat_invite(target, &invite.id)],
        )
        .await;
    }
    Ok((
        StatusCode::CREATED,
        Json(CreateInviteResponse { invite, token }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcceptInviteBody {
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AcceptInviteResponse {
    invite: ChatSessionInvite,
    membership: crate::chat::SessionMembership,
}

async fn accept_invite(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<AcceptInviteBody>,
) -> Result<Json<AcceptInviteResponse>, ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    if !body.token.starts_with("cit_") || body.token.len() < 32 {
        return Err(ChatFailure::Gone);
    }
    let (invite, membership) = state
        .chat_store
        .accept_invite(
            &org_id,
            &token_hash(&body.token),
            grant.user_id.as_str(),
            (state.now)(),
        )
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, policy_event(
        &invite.session_id,
        &membership.user_id,
        (state.now)(),
    ));
    Ok(Json(AcceptInviteResponse { invite, membership }))
}

/// Accept an invite addressed to the caller by name, without its token.
///
/// The token exists for invites nobody was named on: whoever holds it may
/// join. An invite that names a person already says who may join, and the
/// signed-in caller proves who they are, so the id is enough. That is what
/// makes the `chat.invited` notification (ADR-0207) something its recipient
/// can act on. Anyone else gets the same answer as a used invite.
async fn accept_targeted_invite(
    State(state): State<AppState>,
    Path((org_id, invite_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<AcceptInviteResponse>, ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    let (invite, membership) = state
        .chat_store
        .accept_targeted_invite(&org_id, &invite_id, grant.user_id.as_str(), (state.now)())
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, policy_event(
        &invite.session_id,
        &membership.user_id,
        (state.now)(),
    ));
    Ok(Json(AcceptInviteResponse { invite, membership }))
}

async fn revoke_invite(
    State(state): State<AppState>,
    Path((org_id, session_id, invite_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<ChatSessionInvite>, ChatFailure> {
    visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::ManageMembers,
    )
    .await?;
    Ok(Json(
        state
            .chat_store
            .revoke_invite(&org_id, &session_id, &invite_id)
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

/// "The room's settings changed": not stored, sequence 0, so every member's
/// client pulls the session again and its mirror follows.
fn session_updated_event(
    session_id: &str,
    user_id: &str,
    room_settings_revision: i64,
    now: i64,
) -> SessionEvent {
    SessionEvent {
        id: format!("evt_{}", Uuid::new_v4().simple()),
        session_id: session_id.into(),
        sequence: 0,
        kind: "session.updated".into(),
        actor_kind: "system".into(),
        actor_id: "system".into(),
        actor_label: None,
        payload: serde_json::json!({"userId":user_id,"roomSettingsRevision":room_settings_revision}),
        created_at: now,
        operation_id: format!("room_settings_{}", Uuid::new_v4().simple()),
    }
}

/// Why a room's assistant stayed silent, in the session audit (ADR-0177
/// batch 5): the room is asleep. `trigger` is `message` for a human turn the
/// room did not answer, `request` for an AI request it refused.
#[allow(clippy::too_many_arguments)]
async fn record_silence_verdict(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    session: &crate::chat::SharedSession,
    actor_user_id: &str,
    message_id: &str,
    trigger: &str,
    now: i64,
) -> Result<(), ChatFailure> {
    state
        .store
        .append_authorization_audit(AuthorizationAuditEvent {
            id: format!("aud_{}", Uuid::new_v4().simple()),
            org_id: org_id.to_owned(),
            workspace_id: Some(session.workspace_id.clone()),
            actor_user_id: actor_user_id.to_owned(),
            target_user_id: None,
            invitation_id: None,
            action: crate::chat::ROOM_SILENCE_AUDIT_ACTION.to_owned(),
            old_role: None,
            new_role: None,
            reason: "reply_mode_asleep".to_owned(),
            request_id: headers
                .get("x-request-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("req_{}", Uuid::new_v4().simple())),
            grant_id: None,
            source: serde_json::json!({
                "resourceType": "chat_session",
                "resourceId": session.id,
                "policyRevision": session.policy_revision,
                "allowed": true,
                "messageId": message_id,
                "trigger": trigger,
                "replyMode": session.reply_mode,
            }),
            created_at: now,
        })
        .await
        .map_err(ChatFailure::Store)
}

fn policy_event(session_id: &str, user_id: &str, now: i64) -> SessionEvent {
    SessionEvent {
        id: format!("evt_{}", Uuid::new_v4().simple()),
        session_id: session_id.into(),
        sequence: 0,
        kind: "member.updated".into(),
        actor_kind: "system".into(),
        actor_id: "system".into(),
        actor_label: None,
        payload: serde_json::json!({"userId":user_id,"policyChanged":true}),
        created_at: now,
        operation_id: format!("policy_{}", Uuid::new_v4().simple()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventQuery {
    #[serde(default)]
    after_sequence: i64,
    limit: Option<i64>,
}
async fn list_events(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<EventQuery>,
) -> Result<Json<Vec<SessionEvent>>, ChatFailure> {
    visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    let events = state
        .chat_store
        .list_session_events(
            &org_id,
            &session_id,
            query.after_sequence,
            query.limit.unwrap_or(200).clamp(1, 500),
        )
        .await
        .map_err(ChatFailure::Store)?;
    let targets: Vec<_> = events
        .iter()
        .flat_map(|event| {
            ["messageId", "targetMessageId"]
                .into_iter()
                .filter_map(move |field| {
                    event
                        .payload
                        .get(field)
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                })
        })
        .collect();
    if targets.is_empty() {
        return Ok(Json(events));
    }
    let redacted = state
        .chat_store
        .find_redactions(&org_id, &session_id, Some(&targets))
        .await
        .map_err(ChatFailure::Store)?
        .into_iter()
        .collect();
    Ok(Json(project_redacted_events(events, &redacted)))
}

fn project_redacted_events(
    events: Vec<SessionEvent>,
    redacted: &HashSet<String>,
) -> Vec<SessionEvent> {
    events
        .into_iter()
        .map(|event| project_redacted_event(event, redacted))
        .collect()
}

fn project_redacted_event(mut event: SessionEvent, redacted: &HashSet<String>) -> SessionEvent {
    let message_id = event
        .payload
        .get("messageId")
        .and_then(serde_json::Value::as_str);
    let target_message_id = event
        .payload
        .get("targetMessageId")
        .and_then(serde_json::Value::as_str);
    let sanitized_id = message_id
        .filter(|id| redacted.contains(*id))
        .or_else(|| target_message_id.filter(|id| redacted.contains(*id)));
    if let Some(message_id) = sanitized_id {
        event.payload = if event.kind == "message.created" {
            serde_json::json!({"messageId": message_id, "redacted": true})
        } else {
            serde_json::json!({"targetMessageId": message_id, "redacted": true})
        };
    }
    event
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionAuditQuery {
    limit: Option<usize>,
    /// Keyset cursor: the last event of the previous page.
    before_created_at: Option<i64>,
    before_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionAuditEvent {
    id: String,
    org_id: String,
    workspace_id: Option<String>,
    session_id: String,
    actor_user_id: String,
    action: String,
    resource_type: String,
    resource_id: String,
    allowed: bool,
    reason: String,
    policy_revision: i64,
    created_at: i64,
    /// A silence verdict's message, and whether a turn (`message`) or a
    /// request (`request`) went unanswered.
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trigger: Option<String>,
}

async fn list_session_audit(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    Query(query): Query<SessionAuditQuery>,
    headers: HeaderMap,
) -> Result<Json<Vec<SessionAuditEvent>>, ChatFailure> {
    visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::AuditMetadata,
    )
    .await?;
    let before = match (query.before_created_at, query.before_id) {
        (Some(at), Some(id)) => Some((at, id)),
        (None, None) => None,
        _ => return Err(ChatFailure::BadRequest("beforeCreatedAt and beforeId go together".into())),
    };
    // The session is a filter of the read, not of its result. Cutting
    // the org's newest events first let every other conversation's traffic
    // push this one's history out of the page.
    let events = state
        .store
        .query_authorization_audit(
            &org_id,
            &crate::store::AuditQuery {
                resource_id: Some(session_id.clone()),
                before,
                limit: query.limit.unwrap_or(200).clamp(1, crate::store::AuditQuery::MAX_LIMIT),
                ..crate::store::AuditQuery::default()
            },
        )
        .await
        .map_err(ChatFailure::Store)?
        .into_iter()
        .filter_map(|event| {
            let resource_id = crate::store::audit_resource_id(&event);
            if resource_id != session_id {
                return None;
            }
            let resource_type = event
                .source
                .get("resourceType")
                .and_then(|value| value.as_str())
                .unwrap_or("chat_session")
                .to_owned();
            let allowed = event
                .source
                .get("allowed")
                .and_then(|value| value.as_bool())
                .unwrap_or(true);
            let policy_revision = event
                .source
                .get("policyRevision")
                .and_then(|value| value.as_i64())
                .unwrap_or(0);
            Some(SessionAuditEvent {
                id: event.id,
                org_id: event.org_id,
                workspace_id: event.workspace_id,
                session_id: session_id.clone(),
                actor_user_id: event.actor_user_id,
                action: event.action,
                resource_type,
                resource_id,
                allowed,
                reason: event.reason,
                policy_revision,
                created_at: event.created_at,
                message_id: event
                    .source
                    .get("messageId")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned),
                trigger: event
                    .source
                    .get("trigger")
                    .and_then(|value| value.as_str())
                    .map(str::to_owned),
            })
        })
        .collect();
    Ok(Json(events))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateBreakGlassBody {
    reason: String,
    duration_ms: i64,
    operation_id: String,
}

async fn require_break_glass_admin(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    session_id: &str,
) -> Result<
    (
        crate::chat::SharedSession,
        cognia_tenant_auth::grant::GrantClaims,
    ),
    ChatFailure,
> {
    let grant = claims(state, headers, org_id).await?;
    let session = state
        .chat_store
        .admin_session(org_id, session_id)
        .await
        .map_err(|_| ChatFailure::Hidden)?;
    let membership = crate::auth::caller_membership(state.store.as_ref(), &grant, Some(&session.workspace_id))
        .await
        .map_err(|_| ChatFailure::Hidden)?;
    if !matches!(membership.org_role, Some(OrgRole::Owner | OrgRole::Admin)) {
        return Err(ChatFailure::Hidden);
    }
    authorize_workspace(
        state.store.as_ref(),
        &grant,
        &session.workspace_id,
        WorkspaceCapability::Manage,
    )
    .await
    .map_err(|_| ChatFailure::Hidden)?;
    Ok((session, grant))
}

fn break_glass_request_id(headers: &HeaderMap, fallback: &str) -> String {
    headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(fallback)
        .to_owned()
}

async fn create_break_glass(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateBreakGlassBody>,
) -> Result<(StatusCode, Json<crate::chat_store::BreakGlassGrant>), ChatFailure> {
    let (session, actor) =
        require_break_glass_admin(&state, &headers, &org_id, &session_id).await?;
    // ADR-0272 §3.2: administrators cannot self-approve break-glass reads into
    // private member partitions or isolated assistance projections (typed scope,
    // never string prefixes).
    if !session.isolation_scope.allows_admin_break_glass() {
        return Err(ChatFailure::Forbidden);
    }
    let reason = body.reason.trim();
    if reason.len() < 8 || !(60_000..=60 * 60_000).contains(&body.duration_ms) {
        return Err(ChatFailure::BadRequest(
            "break-glass requires a reason and a duration from one minute to one hour".into(),
        ));
    }
    if body.operation_id.trim().is_empty() {
        return Err(ChatFailure::BadRequest("operationId must not be blank".into()));
    }
    let now = (state.now)();
    let grant_id = format!("bg_{}", Uuid::new_v4().simple());
    // The grant and the record of it commit together. A grant whose
    // audit could not be written never exists, so a failed request leaves
    // nothing behind and its retry (same operation id) starts clean.
    let audit = AuthorizationAuditEvent {
        id: format!("aud_{}", Uuid::new_v4().simple()),
        org_id: org_id.clone(),
        workspace_id: Some(session.workspace_id.clone()),
        actor_user_id: actor.user_id.to_string(),
        target_user_id: None,
        invitation_id: None,
        action: SessionAction::BreakGlassRead.as_str().to_owned(),
        old_role: None,
        new_role: None,
        reason: reason.to_owned(),
        request_id: break_glass_request_id(&headers, "break-glass"),
        grant_id: Some(actor.grant_id.to_string()),
        source: serde_json::json!({
            "resourceType":"chat_session",
            "resourceId":session_id,
            "breakGlassGrantId":grant_id,
            "operationId":body.operation_id,
            "phase":"granted",
            "expiresAt":now + body.duration_ms,
            "allowed":true,
        }),
        created_at: now,
    };
    let grant = state
        .chat_store
        .create_break_glass_grant(
            NewBreakGlassGrant {
                id: grant_id,
                org_id: org_id.clone(),
                workspace_id: session.workspace_id.clone(),
                session_id: session_id.clone(),
                granted_to_user_id: actor.user_id.to_string(),
                reason: reason.to_owned(),
                expires_at: now + body.duration_ms,
                created_at: now,
                operation_id: body.operation_id,
            },
            audit,
        )
        .await
        .map_err(ChatFailure::Store)?;
    Ok((StatusCode::CREATED, Json(grant)))
}

/// The session's emergency grants, newest first, so an admin who reopens the
/// panel can still see an open one and end it.
async fn list_break_glass(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::chat_store::BreakGlassGrant>>, ChatFailure> {
    require_break_glass_admin(&state, &headers, &org_id, &session_id).await?;
    Ok(Json(
        state
            .chat_store
            .list_break_glass_grants(&org_id, &session_id)
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeBreakGlassBody {
    #[serde(default)]
    reason: Option<String>,
}

/// End an emergency read before it expires. Any org owner or admin who
/// may open break-glass on the session may close it, the holder included;
/// the next raw read is refused at once. Idempotent and audited once.
async fn revoke_break_glass(
    State(state): State<AppState>,
    Path((org_id, session_id, grant_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<RevokeBreakGlassBody>>,
) -> Result<Json<crate::chat_store::BreakGlassGrant>, ChatFailure> {
    let (session, actor) =
        require_break_glass_admin(&state, &headers, &org_id, &session_id).await?;
    let now = (state.now)();
    let reason = body
        .and_then(|Json(body)| body.reason)
        .map(|reason| reason.trim().to_owned())
        .filter(|reason| !reason.is_empty())
        .unwrap_or_else(|| "break-glass revoked".to_owned());
    let audit = AuthorizationAuditEvent {
        id: format!("aud_{}", Uuid::new_v4().simple()),
        org_id: org_id.clone(),
        workspace_id: Some(session.workspace_id.clone()),
        actor_user_id: actor.user_id.to_string(),
        target_user_id: None,
        invitation_id: None,
        action: "session.breakGlassRevoked".to_owned(),
        old_role: None,
        new_role: None,
        reason,
        request_id: break_glass_request_id(&headers, "break-glass-revoke"),
        grant_id: Some(actor.grant_id.to_string()),
        source: serde_json::json!({
            "resourceType":"chat_session",
            "resourceId":session_id,
            "breakGlassGrantId":grant_id,
            "phase":"revoked",
            "allowed":true,
        }),
        created_at: now,
    };
    Ok(Json(
        state
            .chat_store
            .revoke_break_glass_grant(&org_id, &session_id, &grant_id, now, audit)
            .await
            .map_err(|error| match error {
                StoreError::NotFound => ChatFailure::Hidden,
                other => ChatFailure::Store(other),
            })?,
    ))
}

/// Tell the conversation's members that its content was read under an
/// emergency grant: once per grant, on its first raw read. The read is
/// audited before content leaves; this is the person-facing half.
async fn deliver_break_glass_read(
    state: &AppState,
    session: &crate::chat::SharedSession,
    reader_user_id: &str,
    grant_id: &str,
) {
    let members = match state.chat_store.list_members(&session.org_id, &session.id).await {
        Ok(members) => members,
        Err(error) => {
            tracing::warn!(%error, "break-glass notification: members unavailable");
            return;
        }
    };
    let drafts = members
        .iter()
        .map(|member| {
            crate::notifications::Draft::chat_session(
                &member.user_id,
                crate::notifications::NotificationKind::ChatBreakGlassRead,
                &session.id,
                format!("chat.break_glass_read:{grant_id}"),
            )
        })
        .collect();
    crate::notifications::deliver(state, &session.org_id, &session.workspace_id, reader_user_id, drafts).await;
}

async fn list_break_glass_events(
    State(state): State<AppState>,
    Path((org_id, session_id, grant_id)): Path<(String, String, String)>,
    Query(query): Query<EventQuery>,
    headers: HeaderMap,
) -> Result<Json<Vec<SessionEvent>>, ChatFailure> {
    let (session, actor) = require_break_glass_admin(&state, &headers, &org_id, &session_id).await?;
    if !session.isolation_scope.allows_admin_break_glass() {
        return Err(ChatFailure::Forbidden);
    }
    let grant = state
        .chat_store
        .valid_break_glass_grant(
            &org_id,
            &session_id,
            &grant_id,
            actor.user_id.as_str(),
            (state.now)(),
        )
        .await
        .map_err(|error| match error {
            StoreError::InvitationUnavailable => ChatFailure::Gone,
            other => ChatFailure::Store(other),
        })?;
    let now = (state.now)();
    state
        .store
        .append_authorization_audit(AuthorizationAuditEvent {
            id: format!("aud_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: None,
            actor_user_id: actor.user_id.to_string(),
            target_user_id: None,
            invitation_id: None,
            action: SessionAction::BreakGlassRead.as_str().to_owned(),
            old_role: None,
            new_role: None,
            reason: grant.reason.clone(),
            request_id: break_glass_request_id(&headers, "break-glass-read"),
            grant_id: Some(actor.grant_id.to_string()),
            source: serde_json::json!({
                "resourceType":"chat_session",
                "resourceId":session_id,
                "breakGlassGrantId":grant.id,
                "phase":"read",
                "allowed":true,
                "rawContentAccessed":true,
            }),
            created_at: now,
        })
        .await
        .map_err(ChatFailure::Store)?;
    deliver_break_glass_read(&state, &session, actor.user_id.as_str(), &grant.id).await;
    Ok(Json(
        state
            .chat_store
            .list_session_events(
                &org_id,
                &session_id,
                query.after_sequence,
                query.limit.unwrap_or(200).clamp(1, 500),
            )
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnerlessSessionsQuery {
    workspace_id: Option<String>,
}

/// Org owners and admins find sessions nobody owns (plan §7, F4). The list
/// carries metadata only: reclaiming, not listing, is what grants content.
async fn list_ownerless_sessions(
    State(state): State<AppState>,
    Query(query): Query<OwnerlessSessionsQuery>,
    Path(org_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::chat_store::OwnerlessSession>>, ChatFailure> {
    let grant = claims(&state, &headers, &org_id).await?;
    let membership = crate::auth::caller_membership(state.store.as_ref(), &grant, None)
        .await
        .map_err(|error| match error {
            crate::auth::AuthError::Store(error) => ChatFailure::Store(error),
            _ => ChatFailure::Hidden,
        })?;
    if !matches!(membership.org_role, Some(OrgRole::Owner | OrgRole::Admin)) {
        return Err(ChatFailure::Hidden);
    }
    Ok(Json(
        state
            .chat_store
            .ownerless_sessions_in(&org_id, query.workspace_id.as_deref())
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReclaimOwnershipBody {
    reason: String,
}

/// An org owner or admin takes over a session nobody owns. Like break-glass
/// it needs a stated reason and is audited, but it makes the caller an
/// ordinary owner rather than a time-boxed reader.
async fn reclaim_session_ownership(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<ReclaimOwnershipBody>,
) -> Result<Json<crate::chat::SessionMembership>, ChatFailure> {
    let (session, actor) =
        require_break_glass_admin(&state, &headers, &org_id, &session_id).await?;
    let reason = body.reason.trim();
    if reason.len() < 8 {
        return Err(ChatFailure::BadRequest(
            "reclaiming a session requires a reason".into(),
        ));
    }
    let now = (state.now)();
    let audit = AuthorizationAuditEvent {
        id: format!("aud_{}", Uuid::new_v4().simple()),
        org_id: org_id.clone(),
        workspace_id: Some(session.workspace_id),
        actor_user_id: actor.user_id.to_string(),
        target_user_id: Some(actor.user_id.to_string()),
        invitation_id: None,
        action: "session.ownership.reclaimed".to_owned(),
        old_role: None,
        new_role: Some(SessionRole::Owner.as_str().to_owned()),
        reason: reason.to_owned(),
        request_id: headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("reclaim-ownership")
            .to_owned(),
        grant_id: Some(actor.grant_id.to_string()),
        source: serde_json::json!({
            "resourceType":"chat_session",
            "resourceId":session_id,
            "allowed":true,
        }),
        created_at: now,
    };
    let member = state
        .chat_store
        .reclaim_session_ownership(&org_id, &session_id, actor.user_id.as_str(), now, audit)
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, policy_event(&session_id, actor.user_id.as_str(), now));
    Ok(Json(member))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppendEventBody {
    id: Option<String>,
    kind: String,
    payload: serde_json::Value,
    operation_id: String,
    actor_label: Option<String>,
}

fn message_owned_by(event: &SessionEvent, user_id: &str) -> bool {
    let author = event.payload.get("author");
    match (
        author
            .and_then(|value| value.get("kind"))
            .and_then(|value| value.as_str()),
        author
            .and_then(|value| value.get("id"))
            .and_then(|value| value.as_str()),
    ) {
        (Some("human" | "guest"), Some(author_id)) => author_id == user_id,
        (Some(_), _) => false,
        _ => matches!(event.actor_kind.as_str(), "human" | "guest") && event.actor_id == user_id,
    }
}

fn is_safe_relative_workspace_path(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with('~')
    {
        return false;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !trimmed
        .split(['/', '\\'])
        .any(|segment| segment == "..")
}

fn sanitize_url_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.split(['/', '?', '#', '\\']).next()?;
    if authority.is_empty()
        || authority.contains('@')
        || authority.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    Some(format!("{}://{}", scheme.to_ascii_lowercase(), authority))
}

fn sanitize_shared_diff_stats(value: &mut serde_json::Value) -> bool {
    let Some(obj) = value.as_object_mut() else {
        return false;
    };
    obj.retain(|key, val| {
        matches!(key.as_str(), "added" | "removed" | "files")
            && val.as_f64().is_some_and(f64::is_finite)
    });
    !obj.is_empty()
}

fn sanitize_imported_message_parts(
    payload: &mut serde_json::Value,
    tool_detail: crate::chat::ToolDetail,
) {
    let is_assistant = payload
        .get("role")
        .and_then(serde_json::Value::as_str)
        == Some("assistant");
    let Some(parts) = payload
        .get_mut("parts")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return;
    };
    let mut sanitized = Vec::with_capacity(parts.len());
    for mut part in std::mem::take(parts) {
        let Some(obj) = part.as_object_mut() else {
            sanitized.push(part);
            continue;
        };
        let part_type = obj
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_owned();
        let is_tool = part_type.starts_with("tool-") || part_type == "dynamic-tool";
        let allowed_type = part_type == "text"
            || part_type == "file"
            || is_tool
            || part_type.starts_with("data-shared-");
        if !allowed_type {
            continue;
        }
        if part_type == "file" {
            let url = obj.get("url").and_then(serde_json::Value::as_str);
            let valid_shared_url = url.is_some_and(|u| u.starts_with("cognia://shared-attachment/"));
            let has_inline_text = obj.get("text").is_some_and(serde_json::Value::is_string);
            // Assistant imports may only keep verified shared attachments; user
            // imports may also keep extracted inline text documents without raw data URLs.
            if valid_shared_url {
                obj.remove("text");
            } else if !is_assistant && has_inline_text && url.is_none() {
                // Keep inline extracted text file part on user turn.
            } else {
                continue;
            }
        }
        obj.remove("providerMetadata");
        obj.remove("callProviderMetadata");
        obj.remove("rawInput");
        obj.remove("rawOutput");
        if is_tool && tool_detail == crate::chat::ToolDetail::Summary {
            obj.remove("output");
            obj.remove("result");
            obj.remove("errorText");
            if let Some(input) = obj
                .get_mut("input")
                .and_then(serde_json::Value::as_object_mut)
            {
                input.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "file_path" | "sharedDiffStats" | "paths" | "url"
                    )
                });
                if let Some(stats) = input.get_mut("sharedDiffStats") {
                    if !sanitize_shared_diff_stats(stats) {
                        input.remove("sharedDiffStats");
                    }
                }
                if let Some(fp) = input
                    .get("file_path")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                {
                    if !is_safe_relative_workspace_path(&fp) {
                        input.remove("file_path");
                    }
                }
                if let Some(paths) = input.get_mut("paths").and_then(serde_json::Value::as_array_mut)
                {
                    paths.retain(|entry| {
                        entry
                            .as_str()
                            .is_some_and(is_safe_relative_workspace_path)
                    });
                    if paths.is_empty() {
                        input.remove("paths");
                    }
                }
                if let Some(url) = input
                    .get("url")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                {
                    match sanitize_url_origin(&url) {
                        Some(origin) => {
                            input.insert("url".to_owned(), serde_json::Value::String(origin));
                        }
                        None => {
                            input.remove("url");
                        }
                    }
                }
            }
        }
        sanitized.push(part);
    }
    *parts = sanitized;
}

/// Whose import this session is: its creator's, as its owner.
fn is_importer(session: &crate::chat::SharedSession, member: &crate::chat::SessionMembership) -> bool {
    member.role == SessionRole::Owner && session.created_by_user_id == member.user_id
}

fn normalize_human_message(
    session: &crate::chat::SharedSession,
    member: &crate::chat::SessionMembership,
    payload: &mut serde_json::Value,
) -> Result<(), ChatFailure> {
    if payload
        .get("messageId")
        .and_then(serde_json::Value::as_str)
        .is_none_or(|id| id.trim().is_empty())
        || !payload
            .get("parts")
            .is_some_and(serde_json::Value::is_array)
    {
        return Err(ChatFailure::BadRequest("message is incomplete".into()));
    }
    if session.status == SessionStatus::Importing && is_importer(session, member) {
        // Preserve historical authors and roles only during the creator's
        // explicit private-transcript import, before activation, while
        // enforcing the room's tool_detail policy and stripping reasoning.
        sanitize_imported_message_parts(payload, session.tool_detail);
        return Ok(());
    }
    if payload.get("role").and_then(serde_json::Value::as_str) != Some("user")
        || payload.get("imported").and_then(serde_json::Value::as_bool) == Some(true)
    {
        return Err(ChatFailure::BadRequest(
            "human posts require the user role".into(),
        ));
    }
    payload["author"] = serde_json::json!({
        "kind": if member.guest { "guest" } else { "human" },
        "id": member.user_id,
        "displayName": member.display_name,
    });
    Ok(())
}

fn message_id(payload: &serde_json::Value) -> Option<&str> {
    payload.get("messageId").and_then(serde_json::Value::as_str)
}

fn is_imported(payload: &serde_json::Value) -> bool {
    payload.get("imported").and_then(serde_json::Value::as_bool) == Some(true)
}

/// A person's own turn: a fresh `message.created` with the user role, not an
/// imported transcript line.
fn is_human_turn(event: &NewSessionEvent) -> bool {
    event.kind == "message.created"
        && event.payload.get("role").and_then(serde_json::Value::as_str) == Some("user")
        && !is_imported(&event.payload)
}

fn is_import_replay(
    event: &SessionEvent,
    body: &AppendEventBody,
    actor_id: &str,
    tool_detail: crate::chat::ToolDetail,
) -> bool {
    if event.kind != "message.created"
        || event.actor_id != actor_id
        || event.operation_id != body.operation_id
        || !is_imported(&event.payload)
    {
        return false;
    }
    if event.payload == body.payload {
        return true;
    }
    let other_detail = match tool_detail {
        crate::chat::ToolDetail::Summary => crate::chat::ToolDetail::Full,
        crate::chat::ToolDetail::Full => crate::chat::ToolDetail::Summary,
    };
    for detail in [tool_detail, other_detail] {
        let mut sanitized = body.payload.clone();
        sanitize_imported_message_parts(&mut sanitized, detail);
        if event.payload == sanitized {
            return true;
        }
    }
    false
}

/// The stored event of each line of an import that landed before, `None` for
/// the others. Activation may have succeeded while its response was lost, so
/// exact durable retries stay readable after the import phase closes.
async fn stored_imports(
    state: &AppState,
    session: &crate::chat::SharedSession,
    member: &crate::chat::SessionMembership,
    bodies: &[AppendEventBody],
) -> Result<Vec<Option<SessionEvent>>, ChatFailure> {
    let line = |body: &AppendEventBody| {
        let id = message_id(&body.payload).filter(|_| body.kind == "message.created" && is_imported(&body.payload));
        id.map(str::to_owned)
    };
    let ids: Vec<String> = bodies.iter().filter_map(line).collect();
    if ids.is_empty() {
        return Ok(vec![None; bodies.len()]);
    }
    let stored = state.chat_store.message_events(&session.org_id, &session.id, &ids).await.map_err(ChatFailure::Store)?;
    let stored: HashMap<&str, &SessionEvent> =
        stored.iter().filter_map(|event| Some((message_id(&event.payload)?, event))).collect();
    Ok(bodies
        .iter()
        .map(|body| {
            let event = *stored.get(line(body)?.as_str())?;
            is_import_replay(event, body, &member.user_id, session.tool_detail).then(|| event.clone())
        })
        .collect())
}

/// Refuse a write to a session that takes none any more.
fn require_writable(session: &crate::chat::SharedSession) -> Result<(), ChatFailure> {
    if matches!(session.status, SessionStatus::Archived | SessionStatus::Deleting) {
        return Err(ChatFailure::Forbidden);
    }
    Ok(())
}

/// What a person sends, checked and made ready to store: a message in the
/// shape this session takes from them, and the attachments it names.
fn person_event(
    session: &crate::chat::SharedSession,
    member: &crate::chat::SessionMembership,
    mut body: AppendEventBody,
    now: i64,
) -> Result<PersonEvent, ChatFailure> {
    let created = body.kind == "message.created";
    if created {
        normalize_human_message(session, member, &mut body.payload)?;
    }
    let attachment_ids = if created || body.kind == "message.corrected" {
        shared_attachment_ids(&body.payload)
    } else {
        Vec::new()
    };
    if attachment_ids.len() > MAX_MESSAGE_ATTACHMENTS {
        return Err(ChatFailure::BadRequest(format!(
            "a message names at most {MAX_MESSAGE_ATTACHMENTS} attachments"
        )));
    }
    Ok(PersonEvent {
        event: NewSessionEvent {
            tool_detail_revision: None,
            id: body.id.unwrap_or_else(|| format!("evt_{}", Uuid::new_v4().simple())),
            org_id: session.org_id.clone(),
            workspace_id: session.workspace_id.clone(),
            session_id: session.id.clone(),
            kind: body.kind,
            actor_kind: if member.guest { "guest".into() } else { "human".into() },
            actor_id: member.user_id.clone(),
            actor_label: body.actor_label,
            payload: body.payload,
            now,
            operation_id: body.operation_id,
        },
        attachment_ids,
        imported: created && session.status == SessionStatus::Importing && is_importer(session, member),
    })
}

/// Store a person's events together and tell the session's readers.
async fn append_person_events(
    state: &AppState,
    session: &crate::chat::SharedSession,
    events: Vec<PersonEvent>,
) -> Result<Vec<SessionEvent>, ChatFailure> {
    // Attachments uploaded before the object layer get their object first,
    // outside the transaction that binds them.
    let named: HashSet<&str> =
        events.iter().flat_map(|event| &event.attachment_ids).map(String::as_str).collect();
    if !named.is_empty() {
        let attachments =
            state.chat_store.list_session_attachments(&session.org_id, &session.id).await.map_err(ChatFailure::Store)?;
        for attachment in &attachments {
            if named.contains(attachment.id.as_str()) && attachment.object_id.is_none() && attachment.status == "pending" {
                let _ = attachment_object(state, &session.org_id, &session.workspace_id, attachment).await;
            }
        }
    }
    let stored = state.chat_store.append_person_events(events).await;
    if stored.is_err() {
        state.chat_metrics.event_append_failed();
    }
    let stored = stored.map_err(ChatFailure::Store)?;
    for event in &stored {
        state
            .chat_hub
            .broadcast_event(state.chat_store.as_ref(), &session.org_id, event.clone())
            .await
            .map_err(ChatFailure::Store)?;
    }
    Ok(stored)
}

async fn append_event(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<AppendEventBody>,
) -> Result<(StatusCode, Json<SessionEvent>), ChatFailure> {
    let (session, member) =
        visible(&state, &headers, &org_id, &session_id, SessionAction::Post).await?;
    if !matches!(
        body.kind.as_str(),
        "message.created" | "message.corrected" | "message.redacted"
    ) {
        return Err(ChatFailure::BadRequest(
            "event kind is not client-writable".into(),
        ));
    }
    require_writable(&session)?;
    if body.operation_id.trim().is_empty() {
        return Err(ChatFailure::BadRequest("operationId is required".into()));
    }
    let landed = stored_imports(&state, &session, &member, std::slice::from_ref(&body)).await?;
    if let Some(event) = landed.into_iter().flatten().next() {
        return Ok((StatusCode::CREATED, Json(event)));
    }
    if matches!(body.kind.as_str(), "message.corrected" | "message.redacted") {
        let target_message_id = body
            .payload
            .get("targetMessageId")
            .and_then(|value| value.as_str())
            .ok_or_else(|| ChatFailure::BadRequest("targetMessageId is required".into()))?;
        let target = state
            .chat_store
            .get_message_event(&org_id, &session_id, target_message_id)
            .await
            .map_err(ChatFailure::Store)?;
        if !message_owned_by(&target, &member.user_id) {
            if body.kind == "message.corrected" {
                return Err(ChatFailure::Forbidden);
            }
            visible(
                &state,
                &headers,
                &org_id,
                &session_id,
                SessionAction::RedactAny,
            )
            .await?;
        }
    }
    let now = (state.now)();
    let input = person_event(&session, &member, body, now)?;
    // A human turn an asleep room leaves unanswered, decided before it is
    // stored: a retried append of a message already there had its verdict
    // written the first time.
    let silenced = if session.reply_mode == crate::chat::RoomReplyMode::Asleep
        && is_human_turn(&input.event)
    {
        let id = message_id(&input.event.payload).unwrap_or_default();
        match state.chat_store.get_message_event(&org_id, &session_id, id).await {
            Ok(_) => false,
            Err(StoreError::NotFound) => true,
            Err(error) => return Err(ChatFailure::Store(error)),
        }
    } else {
        false
    };
    let stored = append_person_events(&state, &session, vec![input]).await?;
    let event = stored.into_iter().next().ok_or(ChatFailure::Hidden)?;
    if silenced {
        record_silence_verdict(
            &state,
            &headers,
            &org_id,
            &session,
            &event.actor_id,
            message_id(&event.payload).unwrap_or(event.id.as_str()),
            "message",
            now,
        )
        .await?;
    }
    Ok((StatusCode::CREATED, Json(event)))
}

#[derive(Deserialize)]
struct ImportEventsBody {
    events: Vec<AppendEventBody>,
}

/// Several lines of the creator's import at once: all of them or none, in the
/// order sent. Each is checked, sanitized and replayed as one appended alone.
async fn import_events(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(ImportEventsBody { events }): Json<ImportEventsBody>,
) -> Result<(StatusCode, Json<Vec<SessionEvent>>), ChatFailure> {
    let (session, member) =
        visible(&state, &headers, &org_id, &session_id, SessionAction::Post).await?;
    require_writable(&session)?;
    if !is_importer(&session, &member) {
        return Err(ChatFailure::Forbidden);
    }
    if !(1..=MAX_IMPORT_EVENTS).contains(&events.len()) {
        return Err(ChatFailure::BadRequest(format!("an import carries 1 to {MAX_IMPORT_EVENTS} events")));
    }
    if events.iter().any(|event| event.kind != "message.created") {
        return Err(ChatFailure::BadRequest("an import carries messages only".into()));
    }
    if events.iter().any(|event| event.operation_id.trim().is_empty()) {
        return Err(ChatFailure::BadRequest("operationId is required".into()));
    }
    let landed = stored_imports(&state, &session, &member, &events).await?;
    if session.status != SessionStatus::Importing && landed.iter().any(Option::is_none) {
        return Err(ChatFailure::Store(StoreError::Refused("session_not_importing")));
    }
    let now = (state.now)();
    let rest = events
        .into_iter()
        .zip(&landed)
        .filter(|(_, landed)| landed.is_none())
        .map(|(event, _)| person_event(&session, &member, event, now))
        .collect::<Result<Vec<_>, _>>()?;
    let mut stored = append_person_events(&state, &session, rest).await?.into_iter();
    let events = landed.into_iter().filter_map(|landed| landed.or_else(|| stored.next())).collect();
    Ok((StatusCode::CREATED, Json(events)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TicketResponse {
    ticket: String,
    expires_at: i64,
}
async fn create_stream_ticket(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<TicketResponse>, ChatFailure> {
    let (_, member) = visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    let expires_at = (state.now)() + SOCKET_TICKET_TTL_MS;
    let ticket = state.chat_hub.issue_ticket(SocketTicket {
        org_id,
        session_id,
        user_id: member.user_id,
        expires_at,
    }).await?;
    Ok(Json(TicketResponse { ticket, expires_at }))
}

async fn stream_events(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ChatFailure> {
    let offered = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let ticket_value = offered
        .split(',')
        .map(str::trim)
        .find(|value| value.starts_with("st_"))
        .ok_or(ChatFailure::Unauthorized)?;
    let ticket = state
        .chat_hub
        .consume_ticket(&org_id, ticket_value, (state.now)())
        .await?
        .ok_or(ChatFailure::Gone)?;
    if ticket.session_id != session_id {
        return Err(ChatFailure::Hidden);
    }
    if state.chat_store.effective_member(&org_id, &session_id, &ticket.user_id).await.map_err(ChatFailure::Store)?.is_none() {
        return Err(ChatFailure::Hidden);
    }
    state.chat_metrics.stream_connected();
    let receiver = state.chat_hub.channels.subscribe(&session_id);
    let live = offered
        .split(',')
        .any(|value| value.trim() == "cognia.chat.v2");
    let live_receiver = live.then(|| state.chat_hub.live_channels.subscribe(&session_id));
    Ok(ws
        .protocols(["cognia.chat.v2", "cognia.chat.v1"])
        .on_upgrade(move |socket| async move {
            if live {
                stream_loop_with_live(socket, state, ticket, receiver, live_receiver).await;
            } else {
                stream_loop(socket, state, ticket, receiver).await;
            }
        })
        .into_response())
}
async fn stream_visible(state: &AppState, ticket: &SocketTicket) -> bool {
    state.chat_store.visible_session(&ticket.org_id, &ticket.session_id, &ticket.user_id)
        .await.ok().flatten().is_some()
}

async fn stream_loop(
    socket: WebSocket,
    state: AppState,
    ticket: SocketTicket,
    receiver: broadcast::Receiver<SessionEvent>,
) {
    stream_loop_with_live(socket, state, ticket, receiver, None).await;
}

async fn receive_live(
    receiver: &mut Option<broadcast::Receiver<LiveFrame>>,
) -> Result<LiveFrame, broadcast::error::RecvError> {
    match receiver {
        Some(receiver) => receiver.recv().await,
        None => std::future::pending().await,
    }
}

const STREAM_SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

async fn send_stream_message<S>(socket: &mut S, message: Message) -> bool
where
    S: futures_util::Sink<Message, Error = axum::Error> + Unpin,
{
    matches!(
        tokio::time::timeout(STREAM_SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}

async fn stream_loop_with_live<S>(
    mut socket: S,
    state: AppState,
    ticket: SocketTicket,
    mut receiver: broadcast::Receiver<SessionEvent>,
    mut live_receiver: Option<broadcast::Receiver<LiveFrame>>,
) where
    S: futures_util::Stream<Item = Result<Message, axum::Error>>
        + futures_util::Sink<Message, Error = axum::Error>
        + Unpin,
{
    let v2 = live_receiver.is_some();
    let tick_period = std::time::Duration::from_secs(if v2 { 1 } else { 5 });
    let mut standing_tick = tokio::time::interval_at(tokio::time::Instant::now() + tick_period, tick_period);
    standing_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Do not trust the ticket's earlier standing on a newly upgraded socket.
    let mut standing_checked = None::<tokio::time::Instant>;
    loop {
        let event = tokio::select! {
            _ = standing_tick.tick() => {
                if !stream_visible(&state, &ticket).await {
                    let _ = send_stream_message(&mut socket, Message::Close(None)).await;
                    break;
                }
                standing_checked = Some(tokio::time::Instant::now());
                continue;
            }
            incoming = socket.next() => {
                match incoming {
                    None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => continue,
                }
            }
            frame = receive_live(&mut live_receiver) => {
                let frame = match frame {
                    Ok(frame) => frame,
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::debug!(skipped, "shared chat live receiver skipped frames");
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                };
                // Consult committed tombstones even if the redaction event is
                // still queued, then release the shared lock before socket I/O.
                let Ok(redacted) = state.chat_hub.redacted_set(
                    &ticket.org_id, &ticket.session_id,
                    state.chat_store.redacted_message_ids(&ticket.org_id, &ticket.session_id),
                ).await else { break };
                let is_redacted = frame["messageId"].as_str().is_some_and(|id| redacted.contains(id));
                drop(redacted);
                if is_redacted { continue; }
                if standing_checked.is_none_or(|checked| checked.elapsed() >= std::time::Duration::from_secs(1)) {
                    if !stream_visible(&state, &ticket).await {
                        let _ = send_stream_message(&mut socket, Message::Close(None)).await;
                        break;
                    }
                    standing_checked = Some(tokio::time::Instant::now());
                }
                let text = serde_json::json!({"type":"live", "frame":frame}).to_string();
                // This loop sends sequentially: any later redaction event can
                // only reach this socket after the frame that passed the check.
                if !send_stream_message(&mut socket, Message::Text(text.into())).await { break; }
                continue;
            }
            event = receiver.recv() => match event {
                Ok(event) => event,
                // Stored-event lag still requires cursor recovery.
                Err(_) => {
                    let _ = send_stream_message(&mut socket, Message::Close(None)).await;
                    break;
                }
            }
        };
        if !stream_visible(&state, &ticket).await {
            let _ = send_stream_message(&mut socket, Message::Close(None)).await;
            break;
        }
        // Includes member.updated: its policy change invalidates live standing
        // immediately, while every durable event retains its own check.
        standing_checked = Some(tokio::time::Instant::now());
        let Ok(event) = state
            .chat_hub
            .project_stream_event(state.chat_store.as_ref(), &ticket.org_id, event)
            .await
        else {
            let _ = send_stream_message(&mut socket, Message::Close(None)).await;
            break;
        };
        let text = if v2 {
            serde_json::to_string(&serde_json::json!({"type":"event", "event":event}))
        } else {
            serde_json::to_string(&event)
        };
        let Ok(text) = text else { continue };
        if !send_stream_message(&mut socket, Message::Text(text.into())).await {
            break;
        }
    }
    drop(receiver);
    drop(live_receiver);
    state.chat_hub.prune_idle();
    // A peer that stopped reading may also stall the close handshake. Bound
    // that attempt too; dropping the socket then releases the transport.
    let _ = tokio::time::timeout(STREAM_SEND_TIMEOUT, socket.close()).await;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcquireLeaseBody {
    run_id: String,
    device_id: String,
    operation_id: String,
    token: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LeaseResponse {
    lease: crate::chat_store::ChatRunLease,
    token: String,
}
pub(crate) fn token_hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

async fn get_active_run_lease(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Option<crate::chat_store::ChatRunLease>>, ChatFailure> {
    visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    Ok(Json(
        state
            .chat_store
            .active_run_lease(&org_id, &session_id, (state.now)())
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

async fn acquire_run_lease(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<AcquireLeaseBody>,
) -> Result<(StatusCode, Json<LeaseResponse>), ChatFailure> {
    let (session, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::StartRun,
    )
    .await?;
    if session.status != SessionStatus::Active {
        return Err(ChatFailure::Forbidden);
    }
    if body.token.len() < 32
        || body.token.len() > 256
        || body.run_id.trim().is_empty()
        || body.device_id.trim().is_empty()
        || body.operation_id.trim().is_empty()
    {
        return Err(ChatFailure::BadRequest("invalid run lease".into()));
    }
    let now = (state.now)();
    let token = body.token;
    let lease = state
        .chat_store
        .acquire_run_lease(NewChatRunLease {
            id: format!("lease_{}", Uuid::new_v4().simple()),
            org_id,
            workspace_id: session.workspace_id,
            session_id,
            run_id: body.run_id,
            holder_user_id: member.user_id,
            holder_device_id: body.device_id,
            token_hash: token_hash(&token),
            token_expires_at: now + LEASE_TOKEN_TTL_MS,
            heartbeat_expires_at: now + LEASE_HEARTBEAT_TTL_MS,
            now,
            operation_id: body.operation_id,
        })
        .await;
    if matches!(lease, Err(StoreError::Conflict(_))) {
        state.chat_metrics.lease_conflict();
    }
    let lease = lease.map_err(ChatFailure::Store)?;
    Ok((StatusCode::CREATED, Json(LeaseResponse { lease, token })))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimQueueBody {
    run_id: String,
    device_id: String,
    operation_id: String,
    queue_item_id: String,
    token: String,
    #[serde(default)]
    takeover: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimQueueResponse {
    lease: crate::chat_store::ChatRunLease,
    item: crate::chat_store::ChatRunQueueItem,
    token: String,
}
async fn claim_run_queue(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<ClaimQueueBody>,
) -> Result<Json<ClaimQueueResponse>, ChatFailure> {
    let (session, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::StartRun,
    )
    .await?;
    if session.status != SessionStatus::Active {
        return Err(ChatFailure::Forbidden);
    }
    if body.token.len() < 32
        || body.token.len() > 256
        || body.run_id.trim().is_empty()
        || body.device_id.trim().is_empty()
        || body.operation_id.trim().is_empty()
    {
        return Err(ChatFailure::BadRequest("invalid queue claim".into()));
    }
    let now = (state.now)();
    let (lease, item) = state
        .chat_store
        .claim_run_queue(
            NewChatRunLease {
                id: format!("lease_{}", Uuid::new_v4().simple()),
                org_id,
                workspace_id: session.workspace_id,
                session_id,
                run_id: body.run_id,
                holder_user_id: member.user_id,
                holder_device_id: body.device_id,
                token_hash: token_hash(&body.token),
                token_expires_at: now + LEASE_TOKEN_TTL_MS,
                heartbeat_expires_at: now + LEASE_HEARTBEAT_TTL_MS,
                now,
                operation_id: body.operation_id,
            },
            &body.queue_item_id,
            body.takeover,
        )
        .await
        .map_err(ChatFailure::Store)?;
    Ok(Json(ClaimQueueResponse {
        lease,
        item,
        token: body.token,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatBody {
    device_id: String,
    token: String,
}
async fn heartbeat_run_lease(
    State(state): State<AppState>,
    Path((org_id, session_id, lease_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<HeartbeatBody>,
) -> Result<Json<crate::chat_store::ChatRunLease>, ChatFailure> {
    let (_, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::StartRun,
    )
    .await?;
    let now = (state.now)();
    Ok(Json(
        state
            .chat_store
            .heartbeat_run_lease(
                &org_id,
                &session_id,
                &lease_id,
                &member.user_id,
                &body.device_id,
                &token_hash(&body.token),
                now + LEASE_HEARTBEAT_TTL_MS,
                now,
            )
            .await
            .map_err(ChatFailure::Store)?,
    ))
}
#[derive(Deserialize)]
struct ReleaseQuery {
    status: Option<String>,
}
async fn release_run_lease(
    State(state): State<AppState>,
    Path((org_id, session_id, lease_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Query(query): Query<ReleaseQuery>,
    Json(body): Json<HeartbeatBody>,
) -> Result<Json<crate::chat_store::ChatRunLease>, ChatFailure> {
    let (_, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::StartRun,
    )
    .await?;
    let status = query.status.unwrap_or_else(|| "released".into());
    if !matches!(status.as_str(), "released" | "failed") {
        return Err(ChatFailure::BadRequest(
            "invalid lease terminal status".into(),
        ));
    }
    Ok(Json(
        state
            .chat_store
            .release_run_lease(
                &org_id,
                &session_id,
                &lease_id,
                &member.user_id,
                &body.device_id,
                &token_hash(&body.token),
                (state.now)(),
                &status,
            )
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueRunInputBody {
    payload: serde_json::Value,
    operation_id: String,
}

async fn list_run_queue(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::chat_store::ChatRunQueueItem>>, ChatFailure> {
    visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    Ok(Json(
        state
            .chat_store
            .list_run_queue(&org_id, &session_id)
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

async fn enqueue_run_input(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<EnqueueRunInputBody>,
) -> Result<(StatusCode, Json<crate::chat_store::ChatRunQueueItem>), ChatFailure> {
    let (session, member) =
        visible(&state, &headers, &org_id, &session_id, SessionAction::Post).await?;
    if body.payload.is_null() || body.operation_id.trim().is_empty() {
        return Err(ChatFailure::BadRequest("queue input is incomplete".into()));
    }
    let message_id = body
        .payload
        .get("messageId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ChatFailure::BadRequest("AI request requires a durable messageId".into()))?;
    let message = state
        .chat_store
        .get_message_event(&org_id, &session_id, message_id)
        .await
        .map_err(ChatFailure::Store)?;
    if message
        .payload
        .get("role")
        .and_then(serde_json::Value::as_str)
        != Some("user")
    {
        return Err(ChatFailure::BadRequest(
            "AI request must reference a user message".into(),
        ));
    }
    let redacted = state
        .chat_store
        .redacted_message_ids(&org_id, &session_id)
        .await
        .map_err(ChatFailure::Store)?;
    if redacted.iter().any(|id| id == message_id) {
        return Err(ChatFailure::BadRequest(
            "AI request references a redacted message".into(),
        ));
    }
    if session.reply_mode == crate::chat::RoomReplyMode::Asleep {
        // An asleep room answers nobody, an explicit request included; the
        // refusal is a verdict like any other silence.
        record_silence_verdict(
            &state,
            &headers,
            &org_id,
            &session,
            &member.user_id,
            message_id,
            "request",
            (state.now)(),
        )
        .await?;
        return Err(ChatFailure::Store(StoreError::Conflict(serde_json::json!({
            "reason": "room_asleep",
            "replyMode": session.reply_mode,
        }))));
    }
    let payload = serde_json::json!({"messageId": message_id, "parts": message.payload.get("parts"), "contextSequence": message.sequence});
    let item = state
        .chat_store
        .enqueue_run_input(NewChatRunQueueItem {
            id: format!("queue_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id.clone(),
            session_id: session_id.clone(),
            requested_by_user_id: member.user_id.clone(),
            payload,
            now: (state.now)(),
            operation_id: body.operation_id.clone(),
        })
        .await
        .map_err(ChatFailure::Store)?;
    let event = state
        .chat_store
        .append_session_event(NewSessionEvent {
            tool_detail_revision: None,
            id: format!("evt_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id,
            session_id: session_id.clone(),
            kind: "run.queued".into(),
            actor_kind: if member.guest { "guest" } else { "human" }.into(),
            actor_id: member.user_id,
            actor_label: member.display_name,
            payload: serde_json::json!({"queueItemId":item.id,"position":item.position}),
            now: (state.now)(),
            operation_id: format!("{}:event", body.operation_id),
        })
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, event);
    Ok((StatusCode::CREATED, Json(item)))
}

async fn cancel_run_queue_item(
    State(state): State<AppState>,
    Path((org_id, session_id, item_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<crate::chat_store::ChatRunQueueItem>, ChatFailure> {
    let (_, member) = visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    let elevated = matches!(member.role, SessionRole::Owner | SessionRole::Maintainer);
    Ok(Json(
        state
            .chat_store
            .cancel_run_queue_item(&org_id, &session_id, &item_id, &member.user_id, elevated)
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerRunBody {
    run_id: String,
    payload: serde_json::Value,
    operation_id: String,
}

async fn steer_run(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<SteerRunBody>,
) -> Result<Json<SessionEvent>, ChatFailure> {
    let (session, member) =
        visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    let lease = state
        .chat_store
        .active_run_lease(&org_id, &session_id, (state.now)())
        .await
        .map_err(ChatFailure::Store)?
        .ok_or_else(|| {
            ChatFailure::Store(StoreError::Conflict(
                serde_json::json!({"reason":"no_active_run"}),
            ))
        })?;
    let elevated =
        authorize_session_action(Some(&member), SessionAction::Steer, session.policy_revision)
            .allowed;
    if lease.run_id != body.run_id || (lease.holder_user_id != member.user_id && !elevated) {
        return Err(ChatFailure::Forbidden);
    }
    let event = state
        .chat_store
        .append_session_event(NewSessionEvent {
            tool_detail_revision: None,
            id: format!("evt_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id,
            session_id: session_id.clone(),
            kind: "run.steered".into(),
            actor_kind: if member.guest { "guest" } else { "human" }.into(),
            actor_id: member.user_id,
            actor_label: member.display_name,
            payload: serde_json::json!({"runId":body.run_id,"input":body.payload}),
            now: (state.now)(),
            operation_id: body.operation_id,
        })
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, event.clone());
    Ok(Json(event))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunLiveBody {
    frame: LiveFrame,
    tool_detail_revision: u64,
}

fn is_live_frame(frame: &LiveFrame) -> bool {
    let id = |key| {
        frame
            .get(key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|v| !v.is_empty() && v.encode_utf16().count() <= TRANSCRIPT_LIVE_MAX_ID)
    };
    let count = |key, minimum| {
        frame
            .get(key)
            .and_then(serde_json::Value::as_f64)
            .is_some_and(|v| {
                v >= minimum as f64 && v <= 9_007_199_254_740_991_f64 && v.fract() == 0.0
            })
    };
    let Some(keyframe) = frame.get("keyframe").and_then(serde_json::Value::as_bool) else {
        return false;
    };
    let Some(state) = frame.get("state").and_then(serde_json::Value::as_str) else {
        return false;
    };
    let Some(parts) = frame.get("parts").and_then(serde_json::Value::as_array) else {
        return false;
    };
    id("sessionId")
        && id("messageId")
        && id("replyTo")
        && count("seq", 1)
        && count("base", 0)
        && matches!(state, "streaming" | "settled" | "reset")
        && parts.iter().all(serde_json::Value::is_object)
        && (!keyframe || frame["base"].as_f64() == Some(0.0))
        && (state != "reset" || parts.is_empty())
        // ADR-0253 G15: `extend` appends to a kept part, only on a patch.
        && frame.get("extend").is_none_or(|text| {
            text.as_str().is_some_and(|text| !text.is_empty()) && !keyframe && state != "reset"
        })
        && (frame.get("afterRevision").is_none()
            || (state == "settled" && count("afterRevision", 0)))
        && serde_json::to_vec(frame).is_ok_and(|bytes| bytes.len() <= TRANSCRIPT_LIVE_MAX_BYTES)
}

async fn post_run_live(
    State(state): State<AppState>,
    Path((org_id, session_id, run_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<RunLiveBody>,
) -> Result<StatusCode, ChatFailure> {
    require_shared_chat_protocol(&headers)?;
    if !is_live_frame(&body.frame) || body.frame["sessionId"].as_str() != Some(&session_id) {
        return Err(ChatFailure::BadRequest("invalid live frame".into()));
    }
    let token = headers
        .get("x-cognia-run-token")
        .and_then(|v| v.to_str().ok())
        .ok_or(ChatFailure::Unauthorized)?;
    let message_id = body.frame["messageId"].as_str().expect("validated id");
    // Admission is uncached, even when the durable message ownership is cached.
    state
        .chat_store
        .admit_live_frame(
            RunWrite {
                org_id: &org_id,
                session_id: &session_id,
                run_id: &run_id,
                token_hash: &token_hash(token),
                now: (state.now)(),
            },
            message_id,
            body.tool_detail_revision,
        )
        .await
        .map_err(ChatFailure::Store)?;
    let key = (session_id.clone(), format!("run:{run_id}"), run_id.clone());
    let known = {
        let mut runs = state.chat_hub.run_messages.lock();
        runs.retain(|_, (_, expires)| *expires > (state.now)());
        runs.get(&key)
            .is_some_and(|(ids, _)| ids.contains(message_id))
    };
    if !known {
        let event = state
            .chat_store
            .get_message_event(&org_id, &session_id, message_id)
            .await
            .map_err(ChatFailure::Store)?;
        if event.kind != "message.created" || event.actor_id != format!("run:{run_id}") {
            return Err(ChatFailure::Forbidden);
        }
        // Cache is filled only by append_run_event. Lookup-only requests cannot grow it.
    }
    state.chat_hub.publish_live(&session_id, body.frame);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppendRunEventBody {
    tool_detail_revision: Option<u64>,
    kind: String,
    payload: serde_json::Value,
    operation_id: String,
}

async fn append_run_event(
    State(state): State<AppState>,
    Path((org_id, session_id, run_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<AppendRunEventBody>,
) -> Result<(StatusCode, Json<SessionEvent>), ChatFailure> {
    require_shared_chat_protocol(&headers)?;
    if !matches!(
        body.kind.as_str(),
        "message.created"
            | "message.corrected"
            | "run.started"
            | "run.paused"
            | "run.completed"
            | "run.failed"
    ) {
        return Err(ChatFailure::BadRequest(
            "run event kind is not writable".into(),
        ));
    }
    let token = headers
        .get("x-cognia-run-token")
        .and_then(|value| value.to_str().ok())
        .ok_or(ChatFailure::Unauthorized)?;
    let lease = state
        .chat_store
        .validate_run_token(
            &org_id,
            &session_id,
            &run_id,
            &token_hash(token),
            (state.now)(),
        )
        .await
        .map_err(|_| ChatFailure::Unauthorized)?;
    let (session, member) = state
        .chat_store
        .visible_session(&org_id, &session_id, &lease.holder_user_id)
        .await
        .map_err(ChatFailure::Store)?
        .ok_or(ChatFailure::Hidden)?;
    if !authorize_session_action(
        Some(&member),
        SessionAction::StartRun,
        session.policy_revision,
    )
    .allowed
    {
        return Err(ChatFailure::Forbidden);
    }
    if body.kind == "message.corrected" {
        let target = body
            .payload
            .get("targetMessageId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| ChatFailure::BadRequest("missing correction target".into()))?;
        let original = state
            .chat_store
            .get_message_event(&org_id, &session_id, target)
            .await
            .map_err(ChatFailure::Store)?;
        if original.actor_id != format!("run:{run_id}") {
            return Err(ChatFailure::Forbidden);
        }
    }
    let event = state
        .chat_store
        .append_session_run_event(
            NewSessionEvent {
                tool_detail_revision: body.tool_detail_revision,
                id: format!("evt_{}", Uuid::new_v4().simple()),
                org_id: org_id.clone(),
                workspace_id: session.workspace_id,
                session_id: session_id.clone(),
                kind: body.kind,
                actor_kind: "agent".into(),
                actor_id: format!("run:{run_id}"),
                actor_label: None,
                payload: body.payload,
                now: (state.now)(),
                operation_id: body.operation_id,
            },
            &run_id,
            &token_hash(token),
        )
        .await
        .map_err(ChatFailure::Store)?;
    let key = (event.session_id.clone(), event.actor_id.clone(), run_id);
    if event.kind == "message.created" {
        if let Some(message_id) = event
            .payload
            .get("messageId")
            .and_then(serde_json::Value::as_str)
        {
            let mut runs = state.chat_hub.run_messages.lock();
            runs.retain(|_, (_, expires)| *expires > (state.now)());
            runs.entry(key)
                .or_insert_with(|| (HashSet::new(), lease.token_expires_at))
                .0
                .insert(message_id.to_owned());
        }
    } else if matches!(event.kind.as_str(), "run.completed" | "run.failed") {
        state.chat_hub.run_messages.lock().remove(&key);
    }
    state.chat_hub.publish(&org_id, event.clone());
    Ok((StatusCode::CREATED, Json(event)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateApprovalBody {
    run_id: String,
    action: String,
    risk: String,
    expires_at: i64,
    operation_id: String,
}

async fn list_approvals(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<Vec<crate::chat_store::ChatApprovalRequest>>, ChatFailure> {
    visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    Ok(Json(
        state
            .chat_store
            .list_approvals(&org_id, &session_id, (state.now)())
            .await
            .map_err(ChatFailure::Store)?,
    ))
}

async fn create_approval(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateApprovalBody>,
) -> Result<(StatusCode, Json<crate::chat_store::ChatApprovalRequest>), ChatFailure> {
    let (session, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::StartRun,
    )
    .await?;
    let lease = state
        .chat_store
        .active_run_lease(&org_id, &session_id, (state.now)())
        .await
        .map_err(ChatFailure::Store)?
        .ok_or(ChatFailure::Gone)?;
    if lease.run_id != body.run_id || lease.holder_user_id != member.user_id {
        return Err(ChatFailure::Forbidden);
    }
    let now = (state.now)();
    if body.action.trim().is_empty()
        || !matches!(body.risk.as_str(), "ordinary" | "high")
        || body.expires_at <= now
        || body.expires_at > now + 30 * 60_000
    {
        return Err(ChatFailure::BadRequest(
            "invalid approval request or expiry".into(),
        ));
    }
    let approval = state
        .chat_store
        .create_approval(NewChatApprovalRequest {
            id: format!("apr_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id.clone(),
            session_id: session_id.clone(),
            run_id: body.run_id,
            action: body.action.trim().to_owned(),
            risk: body.risk,
            requested_by_user_id: member.user_id.clone(),
            expires_at: body.expires_at,
            now,
            operation_id: body.operation_id.clone(),
        })
        .await
        .map_err(ChatFailure::Store)?;
    let event = state
        .chat_store
        .append_session_event(NewSessionEvent {
            tool_detail_revision: None,
            id: format!("evt_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id.clone(),
            session_id: session_id.clone(),
            kind: "approval.requested".into(),
            actor_kind: if member.guest { "guest" } else { "human" }.into(),
            actor_id: member.user_id,
            actor_label: member.display_name,
            payload: serde_json::json!({
                "approvalId": approval.id,
                "runId": approval.run_id,
                "action": approval.action,
                "risk": approval.risk,
                "expiresAt": approval.expires_at,
            }),
            now,
            operation_id: format!("{}:event", body.operation_id),
        })
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, event);
    deliver_approval_request(&state, &session, &approval).await;
    Ok((StatusCode::CREATED, Json(approval)))
}

/// Tell the people who may approve a high-risk request that a run is waiting
/// on them (ADR-0207). An ordinary request is resolved by its requester alone
/// (`resolve_approval`), so there is nobody else to tell.
async fn deliver_approval_request(
    state: &AppState,
    session: &crate::chat::SharedSession,
    approval: &crate::chat_store::ChatApprovalRequest,
) {
    if approval.risk != "high" {
        return;
    }
    let members = match state
        .chat_store
        .list_members(&session.org_id, &session.id)
        .await
    {
        Ok(members) => members,
        Err(error) => {
            tracing::warn!(%error, "approval notification: members unavailable");
            return;
        }
    };
    let drafts = members
        .iter()
        .filter(|member| {
            authorize_session_action(
                Some(member),
                SessionAction::ApproveHighRisk,
                session.policy_revision,
            )
            .allowed
        })
        .map(|member| {
            crate::notifications::Draft::chat_session(
                &member.user_id,
                crate::notifications::NotificationKind::ChatApprovalRequested,
                &session.id,
                format!("chat.approval_requested:{}", approval.id),
            )
        })
        .collect();
    crate::notifications::deliver(
        state,
        &session.org_id,
        &session.workspace_id,
        &approval.requested_by_user_id,
        drafts,
    )
    .await;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveApprovalBody {
    status: String,
    base_revision: i64,
}

async fn resolve_approval(
    State(state): State<AppState>,
    Path((org_id, session_id, approval_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<ResolveApprovalBody>,
) -> Result<Json<crate::chat_store::ChatApprovalRequest>, ChatFailure> {
    if !matches!(body.status.as_str(), "approved" | "denied") {
        return Err(ChatFailure::BadRequest(
            "approval status must be approved or denied".into(),
        ));
    }
    let (session, resolver) =
        visible(&state, &headers, &org_id, &session_id, SessionAction::Read).await?;
    let approval = state
        .chat_store
        .get_approval(&org_id, &session_id, &approval_id)
        .await
        .map_err(ChatFailure::Store)?;
    let lease = state
        .chat_store
        .active_run_lease(&org_id, &session_id, (state.now)())
        .await
        .map_err(ChatFailure::Store)?
        .ok_or(ChatFailure::Gone)?;
    if lease.run_id != approval.run_id {
        return Err(ChatFailure::Gone);
    }
    if approval.expires_at <= (state.now)() {
        state.chat_metrics.approval_expired();
        return Err(ChatFailure::Gone);
    }
    let required = if approval.risk == "high" {
        SessionAction::ApproveHighRisk
    } else {
        SessionAction::ApproveOrdinary
    };
    let decision = authorize_session_action(Some(&resolver), required, session.policy_revision);
    if !decision.allowed {
        return Err(ChatFailure::Forbidden);
    }
    if approval.risk == "ordinary" && resolver.user_id != approval.requested_by_user_id {
        return Err(ChatFailure::Forbidden);
    }
    let now = (state.now)();
    let resolved = state
        .chat_store
        .resolve_approval(
            &org_id,
            &session_id,
            &approval_id,
            &resolver.user_id,
            &body.status,
            body.base_revision,
            now,
        )
        .await
        .map_err(ChatFailure::Store)?;
    let event = state
        .chat_store
        .append_session_event(NewSessionEvent {
            tool_detail_revision: None,
            id: format!("evt_{}", Uuid::new_v4().simple()),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id,
            session_id: session_id.clone(),
            kind: "approval.resolved".into(),
            actor_kind: if resolver.guest { "guest" } else { "human" }.into(),
            actor_id: resolver.user_id,
            actor_label: resolver.display_name,
            payload: serde_json::json!({
                "approvalId": resolved.id,
                "status": resolved.status,
                "revision": resolved.revision,
            }),
            now,
            operation_id: format!("approval-resolve:{}:{}", resolved.id, resolved.revision),
        })
        .await
        .map_err(ChatFailure::Store)?;
    state.chat_hub.publish(&org_id, event);
    Ok(Json(resolved))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAttachmentBody {
    file_name: String,
    media_type: String,
    byte_length: i64,
    sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentTicketResponse {
    attachment: ChatAttachment,
    ticket: String,
    expires_at: i64,
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn attachment_ticket_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-cognia-attachment-ticket")
        .and_then(|value| value.to_str().ok())
}

async fn create_attachment(
    State(state): State<AppState>,
    Path((org_id, session_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateAttachmentBody>,
) -> Result<(StatusCode, Json<AttachmentTicketResponse>), ChatFailure> {
    let (session, member) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::AttachmentWrite,
    )
    .await?;
    if body.file_name.trim().is_empty()
        || body.media_type.trim().is_empty()
        || !(0..=state.attachment_max_bytes).contains(&body.byte_length)
        || !valid_sha256(&body.sha256)
    {
        return Err(ChatFailure::BadRequest(
            "invalid attachment metadata".into(),
        ));
    }
    let now = (state.now)();
    let attachment_id = format!("att_{}", Uuid::new_v4().simple());
    let expires_at = now + ATTACHMENT_TICKET_TTL_MS;
    // Reserve capacity before persisting an attachment the caller cannot yet
    // address. A capacity rejection must not leave an orphan pending row.
    let ticket = state.chat_hub.issue_attachment_ticket(AttachmentTicket {
        org_id: org_id.clone(),
        session_id: session_id.clone(),
        attachment_id: attachment_id.clone(),
        user_id: member.user_id.clone(),
        action: AttachmentTicketAction::Upload,
        expires_at,
    }).await?;
    let created = state
        .chat_store
        .create_attachment(NewChatAttachment {
            id: attachment_id.clone(),
            org_id: org_id.clone(),
            workspace_id: session.workspace_id.clone(),
            session_id: session_id.clone(),
            object_key: format!(
                "{}/{}/{}/{}",
                org_id, session.workspace_id, session_id, attachment_id
            ),
            file_name: body.file_name.trim().to_owned(),
            media_type: body.media_type.trim().to_owned(),
            byte_length: body.byte_length,
            sha256: body.sha256.to_ascii_lowercase(),
            created_by_user_id: member.user_id.clone(),
            now,
        })
        .await;
    let attachment = match created {
        Ok(attachment) => attachment,
        Err(error) => {
            state.chat_hub.attachment_tickets.discard(&org_id, &ticket).await;
            return Err(ChatFailure::Store(error));
        }
    };
    Ok((
        StatusCode::CREATED,
        Json(AttachmentTicketResponse {
            attachment,
            ticket,
            expires_at,
        }),
    ))
}

/// The attachment's object. Bytes written before the object layer are
/// registered under their old key the first time they are needed: an
/// available attachment's as they are (they were verified when committed),
/// a pending one's only after reading them back.
async fn attachment_object(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    attachment: &ChatAttachment,
) -> Result<ObjectRecord, ObjectError> {
    if let Some(object_id) = &attachment.object_id {
        return state
            .objects
            .records()
            .object(org_id, object_id)
            .await?
            .ok_or(ObjectError::NotFound);
    }
    let available = attachment.status == "available";
    let object = state
        .objects
        .adopt(
            org_id,
            workspace_id,
            ObjectPurpose::ChatAttachment,
            &attachment.object_key,
            attachment.byte_length,
            &attachment.sha256,
            &attachment.media_type,
            Some(&attachment.created_by_user_id),
            if available { ObjectStatus::Referenced } else { ObjectStatus::Stored },
            !available,
            (state.now)(),
        )
        .await?;
    state
        .chat_store
        .attach_object(
            org_id,
            &attachment.session_id,
            &attachment.id,
            &object.id,
            &object.storage_key,
            (state.now)(),
        )
        .await?;
    Ok(object)
}

/// A reader asks for an attachment that was deleted, or never existed. When a
/// published message names it, answer that it is gone, so the reader shows a
/// placeholder and moves on; a not-found would read as losing the whole
/// conversation. Otherwise it stays hidden.
async fn gone_if_published(state: &AppState, org_id: &str, session_id: &str, attachment_id: &str) -> ChatFailure {
    match state
        .chat_store
        .attachment_reference_event(org_id, session_id, attachment_id)
        .await
    {
        Ok(Some(_)) => ChatFailure::AttachmentUnavailable,
        Ok(None) => ChatFailure::Hidden,
        Err(error) => ChatFailure::Store(error),
    }
}

/// A reader asks for an attachment that is not available. If a published
/// message names it (written before attachments were bound with their
/// message, audit F06), bind it now once its bytes check out; if they never
/// will, record it as unavailable so every reader can move on with a
/// placeholder. An attachment no message names stays hidden.
async fn repair_published_attachment(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    attachment: ChatAttachment,
) -> Result<ChatAttachment, ChatFailure> {
    let Some(event) = state
        .chat_store
        .attachment_reference_event(org_id, &attachment.session_id, &attachment.id)
        .await
        .map_err(ChatFailure::Store)?
    else {
        return Err(ChatFailure::Hidden);
    };
    let now = (state.now)();
    if attachment.status == "unavailable" && now - attachment.updated_at < UNAVAILABLE_RECHECK_MS {
        return Err(ChatFailure::AttachmentUnavailable);
    }
    match attachment_object(state, org_id, workspace_id, &attachment).await {
        Ok(_) => {}
        Err(ObjectError::NotFound | ObjectError::Mismatch(_)) => {
            tracing::warn!(%org_id, attachment_id = %attachment.id, "a published message names attachment bytes that cannot be verified");
            state
                .chat_store
                .mark_attachment_unavailable(org_id, &attachment.session_id, &attachment.id, now)
                .await
                .map_err(ChatFailure::Store)?;
            return Err(ChatFailure::AttachmentUnavailable);
        }
        Err(error) => return Err(error.into()),
    }
    match state
        .chat_store
        .commit_attachment(org_id, &attachment.session_id, &attachment.id, Some(&event.id), now)
        .await
    {
        Ok(bound) => Ok(bound),
        // Another reader bound it a moment earlier.
        Err(StoreError::Conflict(_)) => state
            .chat_store
            .get_attachment(org_id, &attachment.session_id, &attachment.id)
            .await
            .map_err(ChatFailure::Store)
            .and_then(|current| {
                if current.status == "available" {
                    Ok(current)
                } else {
                    Err(ChatFailure::AttachmentUnavailable)
                }
            }),
        Err(error) => Err(ChatFailure::Store(error)),
    }
}

async fn issue_attachment_ticket(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    session_id: &str,
    attachment_id: &str,
    action: AttachmentTicketAction,
) -> Result<AttachmentTicketResponse, ChatFailure> {
    let permission = if action == AttachmentTicketAction::Upload {
        SessionAction::AttachmentWrite
    } else {
        SessionAction::AttachmentRead
    };
    let (session, member) = visible(state, headers, org_id, session_id, permission).await?;
    let mut attachment = match state
        .chat_store
        .get_attachment(org_id, session_id, attachment_id)
        .await
    {
        Ok(attachment) => attachment,
        Err(StoreError::NotFound) if action == AttachmentTicketAction::Download => {
            return Err(gone_if_published(state, org_id, session_id, attachment_id).await);
        }
        Err(error) => return Err(ChatFailure::Store(error)),
    };
    if action == AttachmentTicketAction::Upload {
        state.chat_store.admit_session_write(org_id, session_id).await.map_err(ChatFailure::Store)?;
        if attachment.status != "pending" {
            return Err(ChatFailure::Store(StoreError::Conflict(
                serde_json::to_value(&attachment).unwrap_or_default(),
            )));
        }
    }
    if action == AttachmentTicketAction::Download {
        match attachment.status.as_str() {
            "available" => {}
            "pending" | "unavailable" => {
                attachment =
                    repair_published_attachment(state, org_id, &session.workspace_id, attachment).await?;
            }
            _ => return Err(gone_if_published(state, org_id, session_id, attachment_id).await),
        }
    }
    let expires_at = (state.now)() + ATTACHMENT_TICKET_TTL_MS;
    let ticket = state.chat_hub.issue_attachment_ticket(AttachmentTicket {
        org_id: org_id.to_owned(),
        session_id: session_id.to_owned(),
        attachment_id: attachment_id.to_owned(),
        user_id: member.user_id,
        action,
        expires_at,
    }).await?;
    Ok(AttachmentTicketResponse {
        attachment,
        ticket,
        expires_at,
    })
}

async fn create_attachment_upload_ticket(
    State(state): State<AppState>,
    Path((org_id, session_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<AttachmentTicketResponse>, ChatFailure> {
    Ok(Json(
        issue_attachment_ticket(
            &state,
            &headers,
            &org_id,
            &session_id,
            &attachment_id,
            AttachmentTicketAction::Upload,
        )
        .await?,
    ))
}

async fn create_attachment_download_ticket(
    State(state): State<AppState>,
    Path((org_id, session_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<AttachmentTicketResponse>, ChatFailure> {
    Ok(Json(
        issue_attachment_ticket(
            &state,
            &headers,
            &org_id,
            &session_id,
            &attachment_id,
            AttachmentTicketAction::Download,
        )
        .await?,
    ))
}

async fn authorize_attachment_ticket(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    attachment_id: &str,
    action: AttachmentTicketAction,
) -> Result<(AttachmentTicket, crate::chat::SharedSession, ChatAttachment), ChatFailure> {
    require_shared_chat_protocol(headers)?;
    let ticket = state
        .chat_hub
        .consume_attachment_ticket(
            org_id,
            attachment_ticket_header(headers).unwrap_or_default(),
            action,
            (state.now)(),
        )
        .await?
        .filter(|ticket| ticket.attachment_id == attachment_id)
        .ok_or(ChatFailure::Unauthorized)?;
    let (session, member) = state
        .chat_store
        .visible_session(org_id, &ticket.session_id, &ticket.user_id)
        .await
        .map_err(ChatFailure::Store)?
        .ok_or(ChatFailure::Hidden)?;
    let permission = if action == AttachmentTicketAction::Upload {
        SessionAction::AttachmentWrite
    } else {
        SessionAction::AttachmentRead
    };
    if !authorize_session_action(Some(&member), permission, session.policy_revision).allowed {
        return Err(ChatFailure::Forbidden);
    }
    if action == AttachmentTicketAction::Upload {
        state.chat_store.admit_session_write(org_id, &ticket.session_id).await.map_err(ChatFailure::Store)?;
    }
    let attachment = state
        .chat_store
        .get_attachment(org_id, &ticket.session_id, attachment_id)
        .await
        .map_err(ChatFailure::Store)?;
    Ok((ticket, session, attachment))
}

/// The bytes stream into a new object, checked against the declared length
/// and SHA-256 as they arrive and again by reading them back. Only then does
/// the attachment point at them (still pending: the message that names it
/// binds it).
async fn upload_attachment(
    State(state): State<AppState>,
    Path((org_id, attachment_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Result<StatusCode, ChatFailure> {
    let (ticket, session, attachment) = authorize_attachment_ticket(
        &state,
        &headers,
        &org_id,
        &attachment_id,
        AttachmentTicketAction::Upload,
    )
    .await?;
    if attachment.status != "pending" {
        state.chat_metrics.attachment_failed();
        return Err(ChatFailure::Store(StoreError::Conflict(
            serde_json::to_value(&attachment).unwrap_or_default(),
        )));
    }
    let now = (state.now)();
    let stream = body.into_data_stream().map_err(anyhow::Error::from).boxed();
    let object = state
        .objects
        .put_stream(
            StreamWrite {
                org_id: org_id.clone(),
                workspace_id: session.workspace_id.clone(),
                purpose: ObjectPurpose::ChatAttachment,
                created_by_user_id: Some(ticket.user_id.clone()),
                media_type: attachment.media_type.clone(),
                expected: Some((attachment.byte_length, attachment.sha256.clone())),
                max_bytes: state.attachment_max_bytes,
                status: ObjectStatus::Stored,
                expires_at: None,
            },
            stream,
            now,
        )
        .await
        .map_err(|error| {
            state.chat_metrics.attachment_failed();
            match error {
                ObjectError::Mismatch(_) | ObjectError::TooLarge(_) => ChatFailure::BadRequest(
                    "attachment content does not match declared metadata".into(),
                ),
                other => other.into(),
            }
        })?;
    match state
        .chat_store
        .attach_object(&org_id, &session.id, &attachment_id, &object.id, &object.storage_key, now)
        .await
    {
        Ok(attached) => {
            if let Some(key) = attached.replaced_key {
                state.objects.reclaim_keys_now(&[key]).await;
            }
            Ok(StatusCode::NO_CONTENT)
        }
        Err(error) => {
            state.chat_metrics.attachment_failed();
            if let Err(release) = state.objects.release(&org_id, std::slice::from_ref(&object.id)).await {
                tracing::warn!(%org_id, object_id = %object.id, %release, "an unattached upload stays until the reaper collects it");
            }
            Err(ChatFailure::Store(error))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitAttachmentBody {
    event_id: Option<String>,
}

/// Clients that commit after appending keep working: the append already
/// bound the attachment to the same event, so this succeeds without touching
/// the bytes. A pending attachment from before the object layer is checked
/// by reading its bytes back first.
async fn commit_attachment(
    State(state): State<AppState>,
    Path((org_id, session_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<CommitAttachmentBody>,
) -> Result<Json<ChatAttachment>, ChatFailure> {
    let (session, _) = visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::AttachmentWrite,
    )
    .await?;
    let attachment = state
        .chat_store
        .get_attachment(&org_id, &session_id, &attachment_id)
        .await
        .map_err(ChatFailure::Store)?;
    if attachment.object_id.is_none() && matches!(attachment.status.as_str(), "pending" | "unavailable") {
        if let Err(error) = attachment_object(&state, &org_id, &session.workspace_id, &attachment).await {
            state.chat_metrics.attachment_failed();
            return Err(match error {
                ObjectError::NotFound | ObjectError::Mismatch(_) => {
                    ChatFailure::BadRequest("attachment upload is incomplete".into())
                }
                other => other.into(),
            });
        }
    }
    let committed = state
        .chat_store
        .commit_attachment(
            &org_id,
            &session_id,
            &attachment_id,
            body.event_id.as_deref(),
            (state.now)(),
        )
        .await;
    if committed.is_err() {
        state.chat_metrics.attachment_failed();
    }
    Ok(Json(committed.map_err(ChatFailure::Store)?))
}

/// Streams the attachment, or the byte range asked for. Every response
/// carries the whole object's length and SHA-256, so a client assembling
/// ranges can check the result.
async fn download_attachment(
    State(state): State<AppState>,
    Path((org_id, attachment_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, ChatFailure> {
    let (_, session, attachment) = authorize_attachment_ticket(
        &state,
        &headers,
        &org_id,
        &attachment_id,
        AttachmentTicketAction::Download,
    )
    .await?;
    if attachment.status != "available" {
        return Err(ChatFailure::Hidden);
    }
    let object = attachment_object(&state, &org_id, &session.workspace_id, &attachment)
        .await
        .map_err(|error| match error {
            // An available attachment whose object is gone is a storage fault.
            ObjectError::NotFound => ChatFailure::ObjectStore,
            other => other.into(),
        })?;
    let range = parse_byte_range(
        headers.get(header::RANGE).and_then(|value| value.to_str().ok()),
        object.byte_length,
    )
    .map_err(|_| ChatFailure::RangeNotSatisfiable(object.byte_length))?;
    let partial = range.is_some();
    let read = state.objects.read(&object, range, (state.now)()).await?;
    let mut response = Response::new(axum::body::Body::from_stream(read.stream));
    if partial {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&attachment.media_type) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    headers.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment"));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(read.range.end - read.range.start));
    if partial {
        if let Ok(value) = HeaderValue::from_str(&format!(
            "bytes {}-{}/{}",
            read.range.start,
            read.range.end.saturating_sub(1),
            object.byte_length
        )) {
            headers.insert(header::CONTENT_RANGE, value);
        }
    }
    if let Ok(value) = HeaderValue::from_str(&object.sha256) {
        headers.insert("x-cognia-sha256", value);
    }
    headers.insert("x-cognia-byte-length", HeaderValue::from(object.byte_length));
    Ok(response)
}

async fn delete_attachment(
    State(state): State<AppState>,
    Path((org_id, session_id, attachment_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode, ChatFailure> {
    visible(
        &state,
        &headers,
        &org_id,
        &session_id,
        SessionAction::AttachmentWrite,
    )
    .await?;
    let deleted = state
        .chat_store
        .delete_attachment(&org_id, &session_id, &attachment_id, (state.now)())
        .await
        .map_err(ChatFailure::Store)?;
    // Queued already; delete now if storage answers, else the reaper does.
    state.objects.reclaim_keys_now(&[deleted.object_key]).await;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    #[test]
    fn activated_import_retries_require_the_same_durable_event_and_actor() {
        use super::*;
        let payload =
            serde_json::json!({"messageId":"m", "role":"assistant", "parts":[], "imported":true});
        let event = SessionEvent {
            id: "event".into(),
            session_id: "session".into(),
            sequence: 1,
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: "owner".into(),
            actor_label: None,
            payload: payload.clone(),
            created_at: 1,
            operation_id: "import-op".into(),
        };
        let mut body = AppendEventBody {
            id: None,
            kind: "message.created".into(),
            payload,
            operation_id: "import-op".into(),
            actor_label: None,
        };
        assert!(is_import_replay(
            &event,
            &body,
            "owner",
            crate::chat::ToolDetail::Summary
        ));
        assert!(!is_import_replay(
            &event,
            &body,
            "other-member",
            crate::chat::ToolDetail::Summary
        ));
        body.operation_id = "new-import-op".into();
        assert!(!is_import_replay(
            &event,
            &body,
            "owner",
            crate::chat::ToolDetail::Summary
        ));
        body.operation_id = "import-op".into();
        body.payload["parts"] = serde_json::json!([{"type":"text", "text":"changed"}]);
        assert!(!is_import_replay(
            &event,
            &body,
            "owner",
            crate::chat::ToolDetail::Summary
        ));
    }

    #[test]
    fn ordinary_posts_bind_the_author_and_only_explicit_imports_preserve_roles() {
        use super::*;
        let mut session = crate::chat::SharedSession {
            tool_detail: crate::chat::ToolDetail::Summary,
            tool_detail_revision: 0,
            reply_mode: crate::chat::RoomReplyMode::MentionOnly,
            room_instructions: String::new(),
            room_settings_revision: 0,
            contract_version: crate::admission::COLLAB_PROTOCOL_VERSION as i32,
            id: "session".into(),
            org_id: "org".into(),
            workspace_id: "workspace".into(),
            title: "Chat".into(),
            status: SessionStatus::Active,
            isolation_scope: crate::chat::SessionIsolationScope::WorkspaceShared,
            created_by_user_id: "owner".into(),
            created_at: 1,
            updated_at: 1,
            revision: 1,
            policy_revision: 1,
        };
        let mut member = crate::chat::SessionMembership {
            session_id: "session".into(),
            user_id: "owner".into(),
            role: SessionRole::Owner,
            approver: false,
            guest: false,
            display_name: Some("Owner".into()),
            created_at: 1,
            updated_at: 1,
        };
        let mut payload = serde_json::json!({"messageId":"m", "role":"user", "parts":[], "author":{"kind":"human", "id":"victim"}});
        normalize_human_message(&session, &member, &mut payload).unwrap();
        assert_eq!(payload["author"]["id"], "owner");
        member.guest = true;
        normalize_human_message(&session, &member, &mut payload).unwrap();
        assert_eq!(payload["author"]["kind"], "guest");
        member.guest = false;
        for role in ["assistant", "system", "tool"] {
            payload["role"] = serde_json::json!(role);
            assert!(normalize_human_message(&session, &member, &mut payload).is_err());
        }
        payload["role"] = serde_json::json!("assistant");
        payload["imported"] = serde_json::json!(true);
        session.status = SessionStatus::Importing;
        let historical = payload.clone();
        normalize_human_message(&session, &member, &mut payload).unwrap();
        assert_eq!(payload, historical);
        member.role = SessionRole::Member;
        assert!(normalize_human_message(&session, &member, &mut payload).is_err());
        member.role = SessionRole::Owner;
        member.user_id = "other-owner".into();
        assert!(normalize_human_message(&session, &member, &mut payload).is_err());
        assert!(normalize_human_message(
            &session,
            &member,
            &mut serde_json::json!({"role":"user"})
        )
        .is_err());
        // A blank or non-string id is as incomplete as a missing one.
        normalize_human_message(
            &session,
            &member,
            &mut serde_json::json!({"messageId":"m", "role":"user", "parts":[]}),
        )
        .unwrap();
        for message_id in [serde_json::json!("   "), serde_json::json!(7)] {
            assert!(matches!(
                normalize_human_message(
                    &session,
                    &member,
                    &mut serde_json::json!({"messageId": message_id, "role":"user", "parts":[]})
                ),
                Err(ChatFailure::BadRequest(reason)) if reason == "message is incomplete"
            ));
        }
    }

    #[test]
    fn maintainers_cannot_overwrite_an_owner_through_membership_upsert() {
        use crate::chat::{can_change_member_role, SessionRole};
        assert!(!can_change_member_role(
            SessionRole::Maintainer,
            Some(SessionRole::Owner),
            SessionRole::Member
        ));
        assert!(!can_change_member_role(
            SessionRole::Maintainer,
            None,
            SessionRole::Owner
        ));
        assert!(can_change_member_role(
            SessionRole::Owner,
            Some(SessionRole::Owner),
            SessionRole::Member
        ));
        assert!(can_change_member_role(
            SessionRole::Maintainer,
            Some(SessionRole::Member),
            SessionRole::Viewer
        ));
    }
    use super::*;

    /// Chat tokens are looked up by this hash, so its spelling is part of the
    /// stored schema.
    #[test]
    fn chat_token_hashes_are_lowercase_sha256_hex() {
        assert_eq!(
            token_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[tokio::test]
    async fn export_authorization_uses_current_membership_and_never_caches_success() {
        use crate::chat_store::NewSharedSession;
        use axum::{body::Body, http::Request};
        use cognia_tenant_auth::{grant::GrantClaims, OrgId, UserId};
        use std::sync::Arc;
        use std::time::Duration;
        use tower::ServiceExt;

        let org = "org_acme00000000000000000";
        let user = UserId::parse("usr_aaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let signer = cognia_tenant_auth::grant::GrantSigner::new(&[7; 32]).unwrap();
        let claims = GrantClaims::issue(
            user.clone(),
            OrgId::parse(org).unwrap(),
            None,
            Duration::from_secs(300),
        )
        .unwrap();
        let grant = format!("Bearer {}", signer.sign(&claims).unwrap());
        let store = crate::store::InMemoryStore::new();
        for id in [user.as_str(), "another-owner"] {
            store.add_org_member(org, id, OrgRole::Owner);
        }
        let state = AppState::new(
            Arc::new(store),
            signer,
            Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
        );
        state
            .chat_store
            .create_session(NewSharedSession {
                id: "session".into(),
                org_id: org.into(),
                workspace_id: "workspace".into(),
                title: "Shared".into(),
                status: SessionStatus::Active,
                isolation_scope: crate::chat::SessionIsolationScope::WorkspaceShared,
                created_by_user_id: "another-owner".into(),
                now: 1,
                operation_id: "create".into(),
            })
            .await
            .unwrap();
        let app = routes().with_state(state.clone());
        for (role, guest, expected) in [
            (SessionRole::Owner, false, StatusCode::NO_CONTENT),
            (SessionRole::Maintainer, false, StatusCode::NO_CONTENT),
            (SessionRole::Member, false, StatusCode::FORBIDDEN),
            (SessionRole::Viewer, false, StatusCode::FORBIDDEN),
            (SessionRole::Member, true, StatusCode::FORBIDDEN),
        ] {
            state
                .chat_store
                .put_member(
                    org,
                    "session",
                    "workspace",
                    user.as_str(),
                    role,
                    false,
                    guest,
                    "another-owner",
                    2,
                )
                .await
                .unwrap();
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!(
                            "/v1/orgs/{org}/chat-sessions/session/export-authorization"
                        ))
                        .header("authorization", &grant)
                        .header(
                            "x-cognia-collab-protocol",
                            SHARED_CHAT_PROTOCOL_VERSION.to_string(),
                        )
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), expected, "{role:?} guest={guest}");
            if expected == StatusCode::NO_CONTENT {
                assert_eq!(response.headers()["cache-control"], "no-store");
            }
        }
    }

    #[tokio::test]
    async fn file_share_authorization_needs_files_share_and_the_org_policy() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let (state, grant) = notification_fixture().await;
        let app = routes().with_state(state.clone());
        let ask = |user: &str, scope: &str| {
            Request::builder()
                .uri(format!(
                    "/v1/orgs/{NOTICE_ORG}/chat-sessions/session/export-authorization{scope}"
                ))
                .header("authorization", grant(user))
                .header(
                    "x-cognia-collab-protocol",
                    SHARED_CHAT_PROTOCOL_VERSION.to_string(),
                )
                .body(Body::empty())
                .unwrap()
        };
        state
            .chat_store
            .put_member(
                NOTICE_ORG,
                "session",
                "workspace",
                BOB,
                SessionRole::Member,
                false,
                false,
                ADA,
                2,
            )
            .await
            .unwrap();

        // The owner may; the answer names the policy revision it used.
        let response = app.clone().oneshot(ask(ADA, "?scope=files")).await.unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(response.headers()["x-cognia-file-policy-revision"], "0");
        assert_eq!(response.headers()["cache-control"], "no-store");
        // A member may not, and the transcript scope is unchanged.
        let response = app.clone().oneshot(ask(BOB, "?scope=files")).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = app.clone().oneshot(ask(BOB, "")).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = app
            .clone()
            .oneshot(ask(ADA, "?scope=transcript"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let response = app
            .clone()
            .oneshot(ask(ADA, "?scope=everything"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);

        // The org turns public snapshots off: even the owner is refused, and
        // the refusal is audited against the conversation.
        state
            .file_sharing_store
            .put_file_sharing_policy(
                NOTICE_ORG,
                crate::file_sharing::FileSharingSettings {
                    allow_public_snapshots: false,
                    ..Default::default()
                },
                0,
                ADA,
                5,
            )
            .await
            .unwrap();
        let response = app.clone().oneshot(ask(ADA, "?scope=files")).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let audit = state
            .store
            .list_authorization_audit(NOTICE_ORG, 50)
            .await
            .unwrap();
        assert!(audit.iter().any(|event| event.action == "files.share"
            && event.reason == "org_file_sharing_policy"
            && event.source["policyRevision"] == 1
            && event.source["allowed"] == false));
        // Exporting the transcript is a different question.
        let response = app.oneshot(ask(ADA, "")).await.unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn each_way_of_sharing_files_follows_its_own_org_switch() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let (state, grant) = notification_fixture().await;
        let app = routes().with_state(state.clone());
        let mut revision = 0;
        for (public, live, credentials) in [
            (true, true, true),
            (true, true, false),
            (true, false, false),
            (false, true, true),
            (false, true, false),
            (false, false, false),
        ] {
            state
                .file_sharing_store
                .put_file_sharing_policy(
                    NOTICE_ORG,
                    crate::file_sharing::FileSharingSettings {
                        allow_public_snapshots: public,
                        allow_live_grants: live,
                        allow_protocol_credentials: credentials,
                        ..Default::default()
                    },
                    revision,
                    ADA,
                    5,
                )
                .await
                .unwrap();
            revision += 1;
            for (scope, allowed) in [
                ("files", public),
                ("files-live", live),
                ("files-credentials", credentials),
            ] {
                let ask = |user: &str| {
                    Request::builder()
                        .uri(format!(
                            "/v1/orgs/{NOTICE_ORG}/chat-sessions/session/export-authorization?scope={scope}"
                        ))
                        .header("authorization", grant(user))
                        .header(
                            "x-cognia-collab-protocol",
                            SHARED_CHAT_PROTOCOL_VERSION.to_string(),
                        )
                        .body(Body::empty())
                        .unwrap()
                };
                let expected = if allowed {
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::FORBIDDEN
                };
                let response = app.clone().oneshot(ask(ADA)).await.unwrap();
                assert_eq!(
                    response.status(),
                    expected,
                    "{scope} with public={public} live={live} credentials={credentials}"
                );
                // The policy never stands in for the role.
                let response = app.clone().oneshot(ask(BOB)).await.unwrap();
                assert!(!response.status().is_success(), "{scope} as a plain participant");
            }
        }
    }

    /// A store and state with Ada (owner of `session`), Bob and Cy all in
    /// `workspace`, plus a grant per person.
    async fn notification_fixture() -> (AppState, impl Fn(&str) -> String) {
        use crate::chat_store::NewSharedSession;
        use cognia_tenant_auth::{grant::GrantClaims, OrgId, UserId};
        use std::sync::Arc;
        use std::time::Duration;

        let store = crate::store::InMemoryStore::new();
        store.add_workspace(NOTICE_ORG, "workspace", "Workspace");
        for (user, name) in [(ADA, "Ada"), (BOB, "Bob"), (CY, "Cy")] {
            store.add_user(user, name);
            store.add_org_member(NOTICE_ORG, user, OrgRole::Member);
            store.add_workspace_member(NOTICE_ORG, "workspace", user, WorkspaceRole::Member);
        }
        store.add_workspace_member(NOTICE_ORG, "workspace", ADA, WorkspaceRole::Maintainer);
        store.add_user("usr_authorization_admin", "Organization manager");
        store.add_org_member(NOTICE_ORG, "usr_authorization_admin", OrgRole::Owner);
        let signer = cognia_tenant_auth::grant::GrantSigner::new(&[9; 32]).unwrap();
        let mut state = AppState::new(
            Arc::new(store),
            signer.clone(),
            Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
        );
        state.now = Arc::new(|| 10);
        state
            .chat_store
            .create_session(NewSharedSession {
                id: "session".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                title: "Shared".into(),
                status: SessionStatus::Active,
                isolation_scope: crate::chat::SessionIsolationScope::WorkspaceShared,
                created_by_user_id: ADA.into(),
                now: 1,
                operation_id: "create".into(),
            })
            .await
            .unwrap();
        let grant = move |user: &str| {
            let claims = GrantClaims::issue(
                UserId::parse(user).unwrap(),
                OrgId::parse(NOTICE_ORG).unwrap(),
                None,
                Duration::from_secs(300),
            )
            .unwrap();
            format!("Bearer {}", signer.sign(&claims).unwrap())
        };
        (state, grant)
    }

    #[tokio::test]
    async fn attachments_stream_bind_with_their_message_and_repair_old_messages_over_http() {
        use axum::{body::Body, http::Request};
        use sha2::{Digest, Sha256};
        use tower::ServiceExt;

        let (state, grant) = notification_fixture().await;
        let app = routes().with_state(state.clone());
        let base = format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session");
        let json = |method: &str, path: String, body: serde_json::Value| {
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", grant(ADA))
                .header("content-type", "application/json")
                .header("x-cognia-collab-protocol", SHARED_CHAT_PROTOCOL_VERSION.to_string())
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let read_json = |response: Response| async move {
            serde_json::from_slice::<serde_json::Value>(
                &axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap(),
            )
            .unwrap()
        };
        let object_path = |id: &str| format!("/v1/orgs/{NOTICE_ORG}/chat-attachment-objects/{id}");
        let with_ticket = |method: &str, path: String, ticket: &str, range: Option<&str>, body: Body| {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header("x-cognia-attachment-ticket", ticket)
                .header("x-cognia-collab-protocol", SHARED_CHAT_PROTOCOL_VERSION.to_string());
            if let Some(range) = range {
                request = request.header("range", range);
            }
            request.body(body).unwrap()
        };
        let create = |bytes: &'static [u8]| {
            json(
                "POST",
                format!("{base}/attachments"),
                serde_json::json!({
                    "fileName": "notes.txt",
                    "mediaType": "text/plain",
                    "byteLength": bytes.len(),
                    "sha256": hex::encode(Sha256::digest(bytes)),
                }),
            )
        };
        let message = |operation: &str, attachments: &[&str]| {
            serde_json::json!({
                "kind": "message.created",
                "operationId": operation,
                "payload": {
                    "messageId": format!("msg_{operation}"),
                    "role": "user",
                    "parts": attachments.iter().map(|id| serde_json::json!({
                        "type": "file",
                        "mediaType": "text/plain",
                        "url": format!("{}{id}", crate::chat_store::SHARED_ATTACHMENT_URL_PREFIX),
                    })).collect::<Vec<_>>(),
                },
            })
        };
        // What a server before the fix published: a message naming an
        // attachment it never bound.
        let publish_unbound = |operation: &str, attachment: &str| {
            let state = state.clone();
            let input = crate::chat_store::NewSessionEvent {
                tool_detail_revision: None,
                id: format!("evt_{operation}"),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: "message.created".into(),
                actor_kind: "human".into(),
                actor_id: ADA.into(),
                actor_label: None,
                payload: message(operation, &[attachment])["payload"].clone(),
                now: 5,
                operation_id: operation.into(),
            };
            async move { state.chat_store.append_session_event(input).await.unwrap() }
        };
        let download_ticket = |id: &str| json("POST", format!("{base}/attachments/{id}/download-ticket"), serde_json::json!({}));

        // Upload streams into an object; the message binds it.
        let body: &'static [u8] = b"hello shared world";
        let created = read_json(app.clone().oneshot(create(body)).await.unwrap()).await;
        let id = created["attachment"]["id"].as_str().unwrap().to_owned();
        let ticket = created["ticket"].as_str().unwrap().to_owned();
        let uploaded = app
            .clone()
            .oneshot(with_ticket("PUT", object_path(&id), &ticket, None, Body::from(body)))
            .await
            .unwrap();
        assert_eq!(uploaded.status(), StatusCode::NO_CONTENT);
        let appended = app.clone().oneshot(json("POST", format!("{base}/events"), message("op_send", &[&id]))).await.unwrap();
        assert_eq!(appended.status(), StatusCode::CREATED);
        let event = read_json(appended).await;
        let bound = state.chat_store.get_attachment(NOTICE_ORG, "session", &id).await.unwrap();
        assert_eq!((bound.status.as_str(), bound.event_id.as_deref()), ("available", event["id"].as_str()));
        // An old client's commit afterwards still succeeds.
        let committed = app
            .clone()
            .oneshot(json("POST", format!("{base}/attachments/{id}/commit"), serde_json::json!({"eventId": event["id"]})))
            .await
            .unwrap();
        assert_eq!(committed.status(), StatusCode::OK);

        // Ranged reads carry the whole object's length and digest.
        let ticket = read_json(app.clone().oneshot(download_ticket(&id)).await.unwrap()).await["ticket"].as_str().unwrap().to_owned();
        let ranged = app.clone().oneshot(with_ticket("GET", object_path(&id), &ticket, Some("bytes=6-11"), Body::empty())).await.unwrap();
        assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(ranged.headers()["content-range"], format!("bytes 6-11/{}", body.len()));
        assert_eq!(ranged.headers()["x-cognia-sha256"], hex::encode(Sha256::digest(body)));
        assert_eq!(ranged.headers()["x-cognia-byte-length"], body.len().to_string());
        assert_eq!(axum::body::to_bytes(ranged.into_body(), usize::MAX).await.unwrap().as_ref(), b"shared");
        let ticket = read_json(app.clone().oneshot(download_ticket(&id)).await.unwrap()).await["ticket"].as_str().unwrap().to_owned();
        let outside = app.clone().oneshot(with_ticket("GET", object_path(&id), &ticket, Some("bytes=100-"), Body::empty())).await.unwrap();
        assert_eq!(outside.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(outside.headers()["content-range"], format!("bytes */{}", body.len()));

        // A message naming an attachment that was never uploaded is refused whole.
        let missing = read_json(app.clone().oneshot(create(b"never sent")).await.unwrap()).await;
        let missing_id = missing["attachment"]["id"].as_str().unwrap().to_owned();
        let refused = app.clone().oneshot(json("POST", format!("{base}/events"), message("op_missing", &[&id, &missing_id]))).await.unwrap();
        assert_eq!(refused.status(), StatusCode::CONFLICT);
        assert_eq!(read_json(refused).await["authoritative"]["reason"], "attachment_upload_incomplete");

        // Old messages: bytes that arrived but were never committed are
        // bound on the first read ...
        let late = read_json(app.clone().oneshot(create(b"late bytes")).await.unwrap()).await;
        let late_id = late["attachment"]["id"].as_str().unwrap().to_owned();
        let late_ticket = late["ticket"].as_str().unwrap().to_owned();
        app.clone()
            .oneshot(with_ticket("PUT", object_path(&late_id), &late_ticket, None, Body::from(&b"late bytes"[..])))
            .await
            .unwrap();
        let late_event = publish_unbound("op_late", &late_id).await;
        let repaired = app.clone().oneshot(download_ticket(&late_id)).await.unwrap();
        assert_eq!(repaired.status(), StatusCode::OK);
        let repaired = read_json(repaired).await;
        assert_eq!(repaired["attachment"]["status"], "available");
        assert_eq!(repaired["attachment"]["eventId"].as_str(), Some(late_event.id.as_str()));
        // ... and bytes that never arrived become a placeholder.
        let lost_event = publish_unbound("op_lost", &missing_id).await;
        assert!(lost_event.id.starts_with("evt_"));
        for _ in 0..2 {
            let gone = app.clone().oneshot(download_ticket(&missing_id)).await.unwrap();
            assert_eq!(gone.status(), StatusCode::GONE);
            assert_eq!(read_json(gone).await["reason"], "attachment_unavailable");
        }
        assert_eq!(state.chat_store.get_attachment(NOTICE_ORG, "session", &missing_id).await.unwrap().status, "unavailable");
        // A deleted attachment, or one that never existed, that a message
        // names is gone too; one no message names stays hidden.
        let deleted = app.clone().oneshot(json("DELETE", format!("{base}/attachments/{id}"), serde_json::Value::Null)).await.unwrap();
        assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
        assert_eq!(app.clone().oneshot(download_ticket(&id)).await.unwrap().status(), StatusCode::GONE);
        publish_unbound("op_ghost", "att_ghost").await;
        assert_eq!(app.clone().oneshot(download_ticket("att_ghost")).await.unwrap().status(), StatusCode::GONE);
        assert_eq!(app.clone().oneshot(download_ticket("att_nobody")).await.unwrap().status(), StatusCode::NOT_FOUND);
        // Declared sizes above the deployment's cap are refused up front.
        let too_big = app
            .clone()
            .oneshot(json(
                "POST",
                format!("{base}/attachments"),
                serde_json::json!({
                    "fileName": "big.bin",
                    "mediaType": "application/octet-stream",
                    "byteLength": state.attachment_max_bytes + 1,
                    "sha256": hex::encode(Sha256::digest(b"")),
                }),
            ))
            .await
            .unwrap();
        assert_eq!(too_big.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    const NOTICE_ORG: &str = "org_acme00000000000000000";
    const ADA: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    const BOB: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    const CY: &str = "usr_cccccccccccccccccccccccc";

    #[tokio::test]
    async fn a_named_invitee_is_told_and_only_they_can_accept_by_id() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let (state, grant) = notification_fixture().await;
        let app = routes().with_state(state.clone());
        let send = |method: &str, path: String, user: &str, body: serde_json::Value| {
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", grant(user))
                .header("content-type", "application/json")
                .header(
                    "x-cognia-collab-protocol",
                    SHARED_CHAT_PROTOCOL_VERSION.to_string(),
                )
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let response = app
            .clone()
            .oneshot(send(
                "POST",
                format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/invites"),
                ADA,
                serde_json::json!({
                    "targetUserId": BOB, "role": "member", "expiresAt": 10 + 60_000,
                }),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap(),
        )
        .unwrap();
        let invite_id = created["invite"]["id"].as_str().unwrap().to_owned();

        let told = state
            .notification_store
            .list(NOTICE_ORG, BOB, 0, 10)
            .await
            .unwrap();
        assert_eq!(told.len(), 1);
        assert_eq!(
            told[0].kind,
            crate::notifications::NotificationKind::ChatInvited
        );
        assert_eq!(told[0].subject.entity, "chat_invite");
        assert_eq!(told[0].subject.id, invite_id);
        assert!(state
            .notification_store
            .list(NOTICE_ORG, ADA, 0, 10)
            .await
            .unwrap()
            .is_empty());

        let accept = |user: &str| {
            send(
                "POST",
                format!("/v1/orgs/{NOTICE_ORG}/chat-invites/{invite_id}/accept"),
                user,
                serde_json::json!({}),
            )
        };
        // Cy holds no token and is not named.
        let refused = app.clone().oneshot(accept(CY)).await.unwrap();
        assert_ne!(refused.status(), StatusCode::OK);
        let accepted = app.clone().oneshot(accept(BOB)).await.unwrap();
        assert_eq!(accepted.status(), StatusCode::OK);
        let again = app.oneshot(accept(BOB)).await.unwrap();
        assert_ne!(again.status(), StatusCode::OK, "an invite is used once");
    }

    #[tokio::test]
    async fn a_high_risk_request_reaches_every_other_approver_and_an_ordinary_one_nobody() {
        let (state, _) = notification_fixture().await;
        for (user, role, approver) in [
            (BOB, SessionRole::Member, true),
            (CY, SessionRole::Viewer, false),
        ] {
            state
                .chat_store
                .put_member(
                    NOTICE_ORG,
                    "session",
                    "workspace",
                    user,
                    role,
                    approver,
                    false,
                    ADA,
                    2,
                )
                .await
                .unwrap();
        }
        let session = state
            .chat_store
            .admin_session(NOTICE_ORG, "session")
            .await
            .unwrap();
        let request = |id: &str, risk: &str| crate::chat_store::ChatApprovalRequest {
            id: id.into(),
            session_id: "session".into(),
            run_id: "run".into(),
            action: "deploy".into(),
            risk: risk.into(),
            requested_by_user_id: ADA.into(),
            status: "pending".into(),
            resolved_by_user_id: None,
            resolved_at: None,
            expires_at: 100,
            created_at: 10,
            revision: 1,
        };
        deliver_approval_request(&state, &session, &request("apr_ordinary", "ordinary")).await;
        deliver_approval_request(&state, &session, &request("apr_high", "high")).await;

        let rows = |user: &'static str| {
            let store = state.notification_store.clone();
            async move { store.list(NOTICE_ORG, user, 0, 10).await.unwrap() }
        };
        let bob_rows = rows(BOB).await;
        assert_eq!(bob_rows.len(), 1, "only the high-risk request");
        assert_eq!(bob_rows[0].dedupe_key, "chat.approval_requested:apr_high");
        // The requester is not told about their own request; a viewer cannot
        // approve and is not asked to.
        assert!(rows(ADA).await.is_empty());
        assert!(rows(CY).await.is_empty());
    }

    #[tokio::test]
    async fn idle_stream_releases_its_subscription_when_the_peer_closes() {
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let state = AppState::new(
            Arc::new(crate::store::InMemoryStore::new()),
            cognia_tenant_auth::grant::GrantSigner::new(&[7; 32]).unwrap(),
            Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
        );
        let hub = state.chat_hub.clone();
        let session = "session".to_owned();
        let (ended_tx, ended_rx) = tokio::sync::oneshot::channel();
        let ended = Arc::new(std::sync::Mutex::new(Some(ended_tx)));
        let app = Router::new().route(
            "/stream",
            get(move |ws: WebSocketUpgrade| {
                let state = state.clone();
                let receiver = state.chat_hub.channels.subscribe(&"session".to_owned());
                let ended = ended.clone();
                async move {
                    ws.on_upgrade(move |socket| async move {
                        stream_loop(
                            socket,
                            state,
                            SocketTicket {
                                org_id: "org".into(),
                                session_id: "session".into(),
                                user_id: "user".into(),
                                expires_at: i64::MAX,
                            },
                            receiver,
                        )
                        .await;
                        let _ = ended.lock().unwrap().take().unwrap().send(());
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        client.write_all(b"GET /stream HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").await.unwrap();
        let mut response = Vec::new();
        while !response.ends_with(b"\r\n\r\n") {
            response.push(client.read_u8().await.unwrap());
        }
        assert!(response.starts_with(b"HTTP/1.1 101"));
        assert!(hub.channels.has_subscribers(&session));
        // A client close frame must be masked, including an empty payload.
        client.write_all(&[0x88, 0x80, 0, 0, 0, 0]).await.unwrap();
        let finished = tokio::time::timeout(std::time::Duration::from_secs(1), ended_rx).await;
        server.abort();
        assert!(finished.is_ok(), "idle socket retained its server task");
        assert!(!hub.channels.has_subscribers(&session));
    }

    #[tokio::test]
    async fn a_manager_cannot_assign_creator_ownership_to_a_plain_workspace_writer() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, grant) = notification_fixture().await;
        let app = crate::router(state);
        for (resource, role, expected) in [
            ("members", "owner", StatusCode::FORBIDDEN),
            ("members", "member", StatusCode::CREATED),
            ("invites", "maintainer", StatusCode::FORBIDDEN),
            ("invites", "member", StatusCode::CREATED),
        ] {
            let body = serde_json::json!({"userId":BOB, "targetUserId":BOB, "role":role, "expiresAt":60_010});
            let request = Request::builder().method("POST").uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/{resource}"))
                .header("authorization", grant(ADA)).header("x-cognia-collab-protocol", "2").header("content-type", "application/json")
                .body(Body::from(body.to_string())).unwrap();
            assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected, "{resource}/{role}");
        }
    }

    #[tokio::test]
    async fn workspace_writer_can_import_history_and_activate_the_session_they_created() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, grant) = notification_fixture().await;
        let app = crate::router(state.clone());
        let send = |method: &str, path: String, body: serde_json::Value| Request::builder()
            .method(method).uri(path).header("authorization", grant(BOB))
            .header("x-cognia-collab-protocol", "2").header("content-type", "application/json")
            .body(Body::from(body.to_string())).unwrap();
        let response = app.clone().oneshot(send("POST", format!("/v1/orgs/{NOTICE_ORG}/workspaces/workspace/chat-sessions"),
            serde_json::json!({"title":"Import", "importing":true, "operationId":"writer-create"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let session: serde_json::Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
        let id = session["id"].as_str().unwrap();
        let response = app.clone().oneshot(send("POST", format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/{id}/events"),
            serde_json::json!({"kind":"message.created", "operationId":"writer-import", "payload":{"messageId":"history", "role":"assistant", "parts":[{"type":"text","text":"Imported"}], "imported":true}}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let response = app.oneshot(send("PATCH", format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/{id}"),
            serde_json::json!({"status":"active", "baseRevision":session["revision"], "operationId":"writer-activate"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let (session, member) = state.chat_store.visible_session(NOTICE_ORG, id, BOB).await.unwrap().unwrap();
        assert_eq!(session.status, SessionStatus::Active);
        assert_eq!(member.role, SessionRole::Owner);
    }

    /// One request to the organization's routes, answered.
    async fn ask(
        state: &AppState, authorization: String, method: &str, path: &str, body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        use tower::ServiceExt;
        let request = axum::http::Request::builder().method(method).uri(format!("/v1/orgs/{NOTICE_ORG}/{path}"))
            .header("authorization", authorization).header("x-cognia-collab-protocol", "2")
            .header("content-type", "application/json").body(axum::body::Body::from(body.to_string())).unwrap();
        let response = routes().with_state(state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null))
    }

    /// A new session to import a conversation into.
    async fn draft(state: &AppState, authorization: String, operation: &str) -> serde_json::Value {
        let body = serde_json::json!({"title":"Import", "importing":true, "operationId":operation});
        let (status, session) = ask(state, authorization, "POST", "workspaces/workspace/chat-sessions", body).await;
        assert_eq!(status, StatusCode::CREATED, "{session}");
        session
    }

    fn history(name: &str, parts: serde_json::Value) -> serde_json::Value {
        serde_json::json!({"kind":"message.created", "operationId":format!("op-{name}"), "actorLabel":"Old assistant",
            "payload":{"messageId":name, "role":"assistant", "author":{"kind":"human","id":ADA}, "parts":parts, "imported":true}})
    }

    #[tokio::test]
    async fn an_import_request_treats_each_line_as_one_sent_alone() {
        use serde_json::json;
        let (state, grant) = notification_fixture().await;
        let session = draft(&state, grant(BOB), "draft").await;
        let id = session["id"].as_str().unwrap().to_owned();
        let (import, events) = (format!("chat-sessions/{id}/import"), format!("chat-sessions/{id}/events"));
        let raw = json!([
            {"type":"text", "text":"Done", "providerMetadata":{"trace":1}},
            {"type":"reasoning", "text":"private"},
            {"type":"tool-Read", "toolCallId":"t", "state":"output-available", "input":{"file_path":"src/a.rs", "secret":"x"}, "output":"bytes"},
        ]);
        let kept = json!([
            {"type":"text", "text":"Done"},
            {"type":"tool-Read", "toolCallId":"t", "state":"output-available", "input":{"file_path":"src/a.rs"}},
        ]);
        // Alone, then twice in a request with two more around it.
        let (status, alone) = ask(&state, grant(BOB), "POST", &events, history("m2", raw.clone())).await;
        assert_eq!((status, &alone["payload"]["parts"]), (StatusCode::CREATED, &kept));
        let mut published = state.chat_hub.channels.subscribe(&id);
        let lines = json!({"events":[history("m1", raw.clone()), history("m2", raw.clone()), history("m3", raw.clone())]});
        let (status, stored) = ask(&state, grant(BOB), "POST", &import, lines.clone()).await;
        assert_eq!(status, StatusCode::CREATED, "{stored}");
        assert_eq!(stored[1], alone);
        for (line, message, sequence) in [(0, "m1", 2), (2, "m3", 3)] {
            let event = &stored[line];
            assert_eq!((&event["sequence"], &event["payload"]["messageId"]), (&json!(sequence), &json!(message)));
            assert_eq!((&event["payload"]["parts"], &event["actorLabel"]), (&kept, &json!("Old assistant")));
            assert_eq!(event["payload"]["author"]["id"], ADA, "whoever wrote it then");
            assert_eq!(published.try_recv().unwrap().sequence, sequence);
        }
        assert!(published.try_recv().is_err());

        let bad = |events: serde_json::Value| {
            let (state, grant, import) = (state.clone(), grant(BOB), import.clone());
            async move { ask(&state, grant, "POST", &import, json!({"events":events})).await.0 }
        };
        let mut correction = history("m4", json!([]));
        correction["kind"] = json!("message.corrected");
        let mut unnamed = history("m4", json!([]));
        unnamed["operationId"] = json!(" ");
        let mut incomplete = history("m4", json!([]));
        incomplete["payload"]["parts"] = serde_json::Value::Null;
        let many: Vec<_> = (0..=MAX_IMPORT_EVENTS).map(|n| history(&format!("n{n}"), json!([]))).collect();
        for events in [json!([]), json!(many), json!([history("m5", json!([])), correction]), json!([unnamed]), json!([history("m5", json!([])), incomplete])] {
            assert_eq!(bad(events).await, StatusCode::UNPROCESSABLE_ENTITY);
        }
        // A line whose operation stored something else refuses the whole request.
        let changed = json!({"events":[history("m5", json!([])), history("m2", json!([]))]});
        let (status, refused) = ask(&state, grant(BOB), "POST", &import, changed).await;
        assert_eq!((status, &refused["error"], &refused["authoritative"]["reason"]), (StatusCode::CONFLICT, &json!("conflict"), &json!("operation_id_conflict")));
        assert_eq!(state.chat_store.list_session_events(NOTICE_ORG, &id, 0, 10).await.unwrap().len(), 3);

        // Only whoever makes the import: another member may not, and nobody
        // else knows of it.
        let (status, _) = ask(&state, grant(CY), "POST", &import, lines.clone()).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        state.store.set_workspace_member(NOTICE_ORG, "workspace", CY, WorkspaceRole::Maintainer, revocation_context()).await.unwrap();
        state.chat_store.put_member(NOTICE_ORG, &id, "workspace", CY, SessionRole::Owner, true, false, BOB, 2).await.unwrap();
        let (status, _) = ask(&state, grant(CY), "POST", &import, lines.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Activated while an answer was lost: what landed is still answered.
        let revision = state.chat_store.admin_session(NOTICE_ORG, &id).await.unwrap().revision;
        let activate = json!({"status":"active", "baseRevision":revision, "operationId":"activate"});
        assert_eq!(ask(&state, grant(BOB), "PATCH", &format!("chat-sessions/{id}"), activate).await.0, StatusCode::OK);
        assert_eq!(ask(&state, grant(BOB), "POST", &import, lines).await, (StatusCode::CREATED, stored));
        let late = json!({"events":[history("m1", raw), history("m6", json!([]))]});
        let refused = json!({"error":"session_not_importing", "reason":"session_not_importing"});
        assert_eq!(ask(&state, grant(BOB), "POST", &import, late).await, (StatusCode::CONFLICT, refused));
    }

    #[tokio::test]
    async fn a_hundred_ordinary_messages_fit_one_import_and_more_than_the_limit_says_so() {
        use serde_json::json;
        let (state, grant) = notification_fixture().await;
        let id = draft(&state, grant(BOB), "draft").await["id"].as_str().unwrap().to_owned();
        let import = format!("chat-sessions/{id}/import");
        let of = |count: usize, characters: usize| {
            let text = json!([{"type":"text", "text":"x".repeat(characters)}]);
            json!({"events":(0..count).map(|n| history(&format!("m{n}"), text.clone())).collect::<Vec<_>>()})
        };
        let (status, _) = ask(&state, grant(BOB), "POST", &import, of(2, MAX_CHAT_JSON_BODY_BYTES / 2)).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        let (status, stored) = ask(&state, grant(BOB), "POST", &import, of(MAX_IMPORT_EVENTS, 64 * 1024)).await;
        assert_eq!((status, stored.as_array().map(Vec::len)), (StatusCode::CREATED, Some(MAX_IMPORT_EVENTS)));
    }

    #[tokio::test]
    async fn a_superseded_draft_is_deleted_by_whoever_made_it() {
        use serde_json::json;
        let (state, grant) = notification_fixture().await;
        let session = draft(&state, grant(BOB), "draft").await;
        let (id, revision) = (session["id"].as_str().unwrap().to_owned(), session["revision"].clone());
        let lines = json!({"events":[history("m1", json!([{"type":"text", "text":"Done"}]))]});
        ask(&state, grant(BOB), "POST", &format!("chat-sessions/{id}/import"), lines).await;
        let path = format!("chat-sessions/{id}?operationId=give-up&baseRevision={revision}");
        // Its creator alone has it.
        let (_, listed) = ask(&state, grant(ADA), "GET", "workspaces/workspace/chat-sessions", json!(null)).await;
        assert_eq!(listed.as_array().unwrap().iter().map(|session| &session["id"]).collect::<Vec<_>>(), [&json!("session")]);
        assert_eq!(ask(&state, grant(ADA), "DELETE", &path, json!(null)).await.0, StatusCode::NOT_FOUND);

        assert_eq!(ask(&state, grant(BOB), "DELETE", &path, json!(null)).await.0, StatusCode::ACCEPTED);
        // The content goes in the background.
        for _ in 0..100 {
            if state.chat_store.admin_session(NOTICE_ORG, &id).await.is_err() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(matches!(state.chat_store.admin_session(NOTICE_ORG, &id).await, Err(StoreError::NotFound)));
        assert!(state.chat_store.list_session_events(NOTICE_ORG, &id, 0, 10).await.is_err());
        // The first attempt's operation is free for the next.
        assert_ne!(draft(&state, grant(BOB), "draft").await["id"], id.as_str());
    }

    #[tokio::test]
    async fn a_creation_is_not_answered_with_somebody_elses_session() {
        use serde_json::json;
        let (state, grant) = notification_fixture().await;
        let first = draft(&state, grant(BOB), "shared-operation").await;
        assert_eq!(draft(&state, grant(BOB), "shared-operation").await["id"], first["id"]);
        let body = json!({"title":"Other", "operationId":"shared-operation"});
        let refused = json!({"error":"operation_reused", "reason":"operation_reused"});
        assert_eq!(
            ask(&state, grant(CY), "POST", "workspaces/workspace/chat-sessions", body).await,
            (StatusCode::CONFLICT, refused)
        );
    }

    #[tokio::test]
    async fn a_member_request_changes_what_it_names_from_what_was_seen() {
        use serde_json::json;
        let (state, grant) = notification_fixture().await;
        state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, true, ADA, 2).await.unwrap();
        let path = format!("chat-sessions/session/members/{BOB}");
        let change = |body: serde_json::Value| {
            let (state, grant, path) = (state.clone(), grant(ADA), path.clone());
            async move { ask(&state, grant, "PATCH", &path, body).await }
        };
        for body in [json!({}), json!({"role":"viewer"}), json!({"expectedRole":"member"})] {
            assert_eq!(change(body).await.0, StatusCode::UNPROCESSABLE_ENTITY);
        }
        let (status, member) = change(json!({"role":"viewer", "expectedRole":"member"})).await;
        assert_eq!((status, &member["role"], &member["guest"]), (StatusCode::OK, &json!("viewer"), &json!(true)));
        let (status, refused) = change(json!({"role":"maintainer", "expectedRole":"member"})).await;
        assert_eq!((status, &refused["error"]), (StatusCode::CONFLICT, &json!("conflict")));
        assert_eq!((&refused["authoritative"]["userId"], &refused["authoritative"]["role"]), (&json!(BOB), &json!("viewer")));
        let (status, refused) = change(json!({"approver":true})).await;
        assert_eq!((status, &refused["reason"]), (StatusCode::FORBIDDEN, &json!("guest capability ceiling")));
        let (status, member) = change(json!({"guest":false})).await;
        assert_eq!((status, &member["role"], &member["guest"]), (StatusCode::OK, &json!("viewer"), &json!(false)));
    }

    fn revocation_context() -> crate::store::AuthorizationContext {
        crate::store::AuthorizationContext {
            actor_user_id: "usr_authorization_admin".into(), reason: "offboard".into(), request_id: "request".into(),
            grant_id: None, source: serde_json::json!({}), now: 10,
        }
    }

    #[tokio::test]
    async fn f4_org_admins_list_ownerless_sessions_without_content_and_reclaim_with_a_reason() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, grant) = notification_fixture().await;
        state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, false, ADA, 2).await.unwrap();
        state.store.set_org_member(NOTICE_ORG, CY, OrgRole::Admin, revocation_context()).await.unwrap();
        // Bob is a plain workspace writer, so nobody inherits Ada's session.
        state.store.offboard_org_member(NOTICE_ORG, ADA, revocation_context()).await.unwrap();
        let app = routes().with_state(state.clone());
        let send = |method: &str, path: String, user: &str, body: serde_json::Value| {
            Request::builder().method(method).uri(path).header("authorization", grant(user))
                .header("content-type", "application/json")
                .header("x-cognia-collab-protocol", SHARED_CHAT_PROTOCOL_VERSION.to_string())
                .header("x-request-id", "reclaim-request")
                .body(Body::from(body.to_string())).unwrap()
        };
        let list = format!("/v1/orgs/{NOTICE_ORG}/ownerless-chat-sessions");
        for (workspace, count) in [("workspace", 1), ("other", 0)] {
            let path = format!("{list}?workspaceId={workspace}");
            let response = app.clone().oneshot(send("GET", path, CY, serde_json::Value::Null)).await.unwrap();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let items: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
            assert_eq!(items.len(), count);
        }
        let reclaim = format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/ownership/reclaim");

        let response = app.clone().oneshot(send("GET", list.clone(), BOB, serde_json::Value::Null)).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = app.clone().oneshot(send("GET", list.clone(), CY, serde_json::Value::Null)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let listed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(listed[0]["sessionId"], "session");
        assert_eq!(listed[0]["memberCount"], 1);
        assert_eq!(listed[0]["createdByUserId"], ADA);
        assert!(!String::from_utf8_lossy(&body).contains("Shared"), "the list never carries the title");

        let response = app.clone().oneshot(send("POST", reclaim.clone(), BOB, serde_json::json!({"reason":"I want to run it"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let response = app.clone().oneshot(send("POST", reclaim.clone(), CY, serde_json::json!({"reason":"short"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let response = app.clone().oneshot(send("POST", reclaim.clone(), CY, serde_json::json!({"reason":"Ada left; Bob needs a manager"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let member: serde_json::Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!((member["userId"].as_str(), member["role"].as_str()), (Some(CY), Some("owner")));
        let audit = state.store.list_authorization_audit(NOTICE_ORG, 50).await.unwrap();
        let event = audit.iter().find(|event| event.action == "session.ownership.reclaimed").unwrap();
        assert_eq!((event.actor_user_id.as_str(), event.reason.as_str(), event.request_id.as_str()), (CY, "Ada left; Bob needs a manager", "reclaim-request"));
        assert_eq!(event.source["resourceId"], "session");
        assert!(audit.iter().any(|event| event.action == "session.ownership.vacated"));

        // H02: each refusal names itself at the top level of the body.
        let refused = |response: axum::response::Response| async move {
            assert_eq!(response.status(), StatusCode::CONFLICT);
            serde_json::from_slice::<serde_json::Value>(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
        };
        let again = serde_json::json!({"reason":"Ada left; Bob needs a manager"});
        let response = app.clone().oneshot(send("POST", reclaim.clone(), CY, again.clone())).await.unwrap();
        assert_eq!(refused(response).await, serde_json::json!({"error":"session_has_owner","reason":"session_has_owner"}));
        let mut seen = 0;
        for (next, reason) in [(crate::store::WorkspaceState::Archived, "workspace_archived"), (crate::store::WorkspaceState::Retired, "workspace_retired")] {
            let mut context = revocation_context();
            context.actor_user_id = CY.into();
            let change = crate::store::WorkspaceChange { expected_updated_at: seen, name: None, state: Some(next) };
            seen = state.store.change_workspace(NOTICE_ORG, "workspace", change, context).await.unwrap().updated_at;
            let response = app.clone().oneshot(send("POST", reclaim.clone(), CY, again.clone())).await.unwrap();
            assert_eq!(refused(response).await, serde_json::json!({"error":reason,"reason":reason}));
        }
        let response = app.oneshot(send("GET", list, CY, serde_json::Value::Null)).await.unwrap();
        assert_eq!(axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap().as_ref(), b"[]");
    }

    #[tokio::test]
    async fn a09_break_glass_is_audited_with_its_grant_ends_early_and_tells_the_members_once() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, grant) = notification_fixture().await;
        state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, false, ADA, 2).await.unwrap();
        state.store.set_org_member(NOTICE_ORG, CY, OrgRole::Admin, revocation_context()).await.unwrap();
        let app = routes().with_state(state.clone());
        let send = |method: &str, path: String, user: &str, body: serde_json::Value| {
            Request::builder().method(method).uri(path).header("authorization", grant(user))
                .header("content-type", "application/json")
                .header("x-cognia-collab-protocol", SHARED_CHAT_PROTOCOL_VERSION.to_string())
                .body(Body::from(body.to_string())).unwrap()
        };
        let json = |response: axum::response::Response| async move {
            serde_json::from_slice::<serde_json::Value>(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
        };
        let base = format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/break-glass");
        let open = serde_json::json!({"reason":"incident 42 investigation","durationMs":900_000,"operationId":"bg-op-1"});
        let grants_audited = |state: &AppState| {
            let state = state.clone();
            async move {
                state.store.list_authorization_audit(NOTICE_ORG, 200).await.unwrap()
                    .into_iter().filter(|event| event.source["phase"] == "granted").count()
            }
        };

        let response = app.clone().oneshot(send("POST", base.clone(), CY, open.clone())).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let first = json(response).await;
        // The retry of the same request returns the same grant and audits nothing more.
        let response = app.clone().oneshot(send("POST", base.clone(), CY, open.clone())).await.unwrap();
        assert_eq!(json(response).await["id"], first["id"]);
        assert_eq!(grants_audited(&state).await, 1);
        let grant_id = first["id"].as_str().unwrap().to_owned();

        // First raw read notifies the members (not the reader), once per grant.
        let events = format!("{base}/{grant_id}/events");
        for _ in 0..2 {
            let response = app.clone().oneshot(send("GET", events.clone(), CY, serde_json::Value::Null)).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
        }
        for member in [ADA, BOB] {
            let rows = state.notification_store.list(NOTICE_ORG, member, 0, 50).await.unwrap();
            let reads: Vec<_> = rows.iter().filter(|row| row.kind == crate::notifications::NotificationKind::ChatBreakGlassRead).collect();
            assert_eq!(reads.len(), 1, "{member}");
            assert_eq!(reads[0].subject.id, "session");
            assert_eq!(reads[0].actor_user_id.as_deref(), Some(CY));
        }
        assert!(state.notification_store.list(NOTICE_ORG, CY, 0, 50).await.unwrap().is_empty());

        // Listed for the admin; a plain member may neither list nor end it.
        let response = app.clone().oneshot(send("GET", base.clone(), CY, serde_json::Value::Null)).await.unwrap();
        assert_eq!(json(response).await[0]["id"], grant_id.as_str());
        let revoke = format!("{base}/{grant_id}/revoke");
        let response = app.clone().oneshot(send("POST", revoke.clone(), BOB, serde_json::json!({}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        // ADR-0272 §3.2: private and assistance sessions with arbitrary unprefixed
        // IDs and titles are refused break-glass based on typed isolation_scope.
        for (sid, scope) in [
            ("ses_ordinary_title_1", crate::chat::SessionIsolationScope::MemberPrivate),
            ("ses_ordinary_title_2", crate::chat::SessionIsolationScope::AssistanceProjection),
        ] {
            state
                .chat_store
                .create_session(NewSharedSession {
                    id: sid.into(),
                    org_id: NOTICE_ORG.into(),
                    workspace_id: "workspace".into(),
                    title: "Quarterly review".into(),
                    status: SessionStatus::Active,
                    isolation_scope: scope,
                    created_by_user_id: ADA.into(),
                    now: 20,
                    operation_id: format!("op-{sid}"),
                })
                .await
                .unwrap();
            let private_base = format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/{sid}/break-glass");
            let denied = app
                .clone()
                .oneshot(send(
                    "POST",
                    private_base,
                    CY,
                    serde_json::json!({"reason":"incident 42 investigation","durationMs":900_000,"operationId":format!("bg-{sid}")}),
                ))
                .await
                .unwrap();
            assert_eq!(denied.status(), StatusCode::FORBIDDEN, "scope={scope:?}");
        }

        // Ended early: the next read is refused at once, and the end is audited once.
        let response = app.clone().oneshot(send("POST", revoke.clone(), CY, serde_json::json!({"reason":"done"}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json(response).await["revokedAt"], 10);
        let response = app.clone().oneshot(send("POST", revoke, CY, serde_json::json!({}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response = app.oneshot(send("GET", events, CY, serde_json::Value::Null)).await.unwrap();
        assert_eq!(response.status(), StatusCode::GONE);
        let revoked = state.store.list_authorization_audit(NOTICE_ORG, 200).await.unwrap()
            .into_iter().filter(|event| event.action == "session.breakGlassRevoked").collect::<Vec<_>>();
        assert_eq!(revoked.len(), 1);
        assert_eq!(revoked[0].reason, "done");
    }

    #[tokio::test]
    async fn standing_mutation_handlers_revoke_tickets_and_publish_membership_after_commit() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        for mutation in ["offboard", "remove", "demote"] {
            let (state, grant) = notification_fixture().await;
            state.store.set_org_member(NOTICE_ORG, ADA, OrgRole::Owner, revocation_context()).await.unwrap();
            state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, false, ADA, 2).await.unwrap();
            let ticket = state.chat_hub.issue_ticket(SocketTicket { org_id: NOTICE_ORG.into(), session_id: "session".into(), user_id: BOB.into(), expires_at: SOCKET_TICKET_TTL_MS + 10 }).await.unwrap();
            let attachment_ticket = state.chat_hub.issue_attachment_ticket(AttachmentTicket { org_id: NOTICE_ORG.into(), session_id: "session".into(), user_id: BOB.into(), attachment_id: "attachment".into(), action: AttachmentTicketAction::Download, expires_at: ATTACHMENT_TICKET_TTL_MS + 10 }).await.unwrap();
            let path = if mutation == "offboard" { format!("/v1/orgs/{NOTICE_ORG}/members/{BOB}") } else { format!("/v1/orgs/{NOTICE_ORG}/workspaces/workspace/members/{BOB}") };
            let body = if mutation == "demote" { Body::from(r#"{"role":"viewer","reason":"demote"}"#) } else { Body::empty() };
            let request = Request::builder().method(if mutation == "demote" { "PATCH" } else { "DELETE" }).uri(path)
                .header("authorization", grant(ADA)).header("content-type", "application/json").body(body).unwrap();
            let mut feed = state.feed_hub.subscribe_for_test(NOTICE_ORG);
            let response = crate::router(state.clone()).oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT, "{mutation}");
            assert_eq!(feed.try_recv().unwrap(), crate::feed::FeedFrame::membership(BOB, if mutation == "offboard" { None } else { Some("workspace") }));
            assert!(state.chat_hub.consume_ticket(NOTICE_ORG, &ticket, 10).await.unwrap().is_none());
            assert!(state.chat_hub.consume_attachment_ticket(NOTICE_ORG, &attachment_ticket, AttachmentTicketAction::Download, 10).await.unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn minting_and_pulling_an_invitation_are_announced() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, grant) = notification_fixture().await;
        state.store.set_org_member(NOTICE_ORG, ADA, OrgRole::Owner, revocation_context()).await.unwrap();
        let mut feed = state.feed_hub.subscribe_for_test(NOTICE_ORG);
        let send = |method: &'static str, path: String, body: Body| {
            let request = Request::builder().method(method).uri(path)
                .header("authorization", grant(ADA)).header("content-type", "application/json").body(body).unwrap();
            crate::router(state.clone()).oneshot(request)
        };
        let invitations = format!("/v1/orgs/{NOTICE_ORG}/invitations");
        let response = send("POST", invitations.clone(), Body::from(r#"{"workspaceId":"workspace","workspaceRole":"viewer","reason":"join us"}"#)).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created: serde_json::Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
        let id = created["id"].as_str().unwrap();
        let frame = crate::feed::FeedFrame::invitation(id, Some("workspace"));
        assert_eq!(feed.try_recv().unwrap(), frame);
        let response = send("DELETE", format!("{invitations}/{id}"), Body::empty()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(feed.try_recv().unwrap(), frame);
    }

    #[tokio::test]
    async fn offboarded_grant_cannot_read_post_attach_claim_or_approve() {
        let (state, grant) = notification_fixture().await;
        state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, true, false, ADA, 2).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("authorization", grant(BOB).parse().unwrap());
        headers.insert("x-cognia-collab-protocol", "2".parse().unwrap());
        assert!(visible(&state, &headers, NOTICE_ORG, "session", SessionAction::Post).await.is_ok());
        state.store.offboard_org_member(NOTICE_ORG, BOB, revocation_context()).await.unwrap();
        // The signed grant is unchanged and unexpired throughout this check.
        for action in [SessionAction::Read, SessionAction::Post, SessionAction::AttachmentRead, SessionAction::AttachmentWrite, SessionAction::StartRun, SessionAction::ApproveHighRisk] {
            assert!(matches!(visible(&state, &headers, NOTICE_ORG, "session", action).await, Err(ChatFailure::Hidden)));
        }
        assert!(create_stream_ticket(State(state.clone()), Path((NOTICE_ORG.into(), "session".into())), headers.clone()).await.is_err());
        assert!(issue_attachment_ticket(&state, &headers, NOTICE_ORG, "session", "attachment", AttachmentTicketAction::Download).await.is_err());
        let ticket = SocketTicket { org_id: NOTICE_ORG.into(), session_id: "session".into(), user_id: BOB.into(), expires_at: i64::MAX };
        assert!(!stream_visible(&state, &ticket).await);
    }

    #[tokio::test]
    async fn idle_stream_closes_on_standing_tick_without_an_event() {
        use futures_util::StreamExt;
        let (state, _) = notification_fixture().await;
        state.chat_store.put_member(NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, false, ADA, 2).await.unwrap();
        let stream_state = state.clone();
        let app = Router::new().route("/stream", get(move |ws: WebSocketUpgrade| {
            let state = stream_state.clone();
            async move {
                let receiver = state.chat_hub.channels.subscribe(&"session".to_owned());
                ws.on_upgrade(move |socket| stream_loop(socket, state, SocketTicket {
                    org_id: NOTICE_ORG.into(), session_id: "session".into(), user_id: BOB.into(), expires_at: i64::MAX,
                }, receiver))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}/stream")).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        state.store.offboard_org_member(NOTICE_ORG, BOB, revocation_context()).await.unwrap();
        let closed = tokio::time::timeout(std::time::Duration::from_secs(6), socket.next()).await;
        server.abort();
        assert!(matches!(closed, Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))))));
    }

    /// What the tests of the link between servers need of this hub.
    impl ChatHub {
        pub(crate) fn publish_for_test(&self, org_id: &str, event: SessionEvent) {
            self.publish(org_id, event);
        }

        pub(crate) fn publish_live_for_test(&self, session_id: &str, frame: LiveFrame) {
            self.publish_live(session_id, frame);
        }

        pub(crate) fn subscribe_live_for_test(&self, session_id: &str) -> broadcast::Receiver<LiveFrame> {
            self.live_channels.subscribe(&session_id.to_owned())
        }

        /// What this server holds redacted, read from `stored` if it holds nothing.
        pub(crate) async fn seed_redactions_for_test(&self, org_id: &str, session_id: &str, stored: &[&str]) -> Vec<String> {
            let stored = stored.iter().map(|id| (*id).to_owned()).collect();
            let held = self.redacted_set(org_id, session_id, async { Ok(stored) }).await.unwrap();
            let mut held: Vec<String> = held.iter().cloned().collect();
            held.sort();
            held
        }
    }

    fn hub() -> ChatHub {
        ChatHub::new(Arc::new(crate::stream_tickets::InMemoryTicketStore::default()), Arc::new(PeerLink::default()))
    }

    #[tokio::test]
    async fn a_ticket_outlives_its_time_by_nothing_and_the_mint_time_is_its_own() {
        let hub = hub();
        let socket = |expires_at| SocketTicket {
            org_id: "org".into(),
            session_id: "session".into(),
            user_id: "user".into(),
            expires_at,
        };
        let value = hub.issue_ticket(socket(20)).await.unwrap();
        assert!(hub.consume_ticket("org", &value, 20).await.unwrap().is_none());
        let value = hub.issue_ticket(socket(20)).await.unwrap();
        assert!(hub.consume_ticket("org", &value, 19).await.unwrap().is_some());
        assert_eq!(ticket_failure(TicketError::Capacity).into_response().status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn attachment_tickets_are_action_bound_and_single_use() {
        let hub = hub();
        let ticket = hub
            .issue_attachment_ticket(AttachmentTicket {
                org_id: "org".into(),
                session_id: "session".into(),
                attachment_id: "attachment".into(),
                user_id: "user".into(),
                action: AttachmentTicketAction::Upload,
                expires_at: 20,
            })
            .await
            .unwrap();
        for action in [AttachmentTicketAction::Download, AttachmentTicketAction::Upload] {
            assert!(hub.consume_attachment_ticket("org", &ticket, action, 10).await.unwrap().is_none());
        }
    }

    #[test]
    fn leaving_requires_membership_but_removing_others_requires_management() {
        assert_eq!(
            member_removal_action("member", "member").as_str(),
            "session.read"
        );
        assert_eq!(
            member_removal_action("member", "other").as_str(),
            "session.manageMembers"
        );
        assert!(
            !authorize_session_action(None, member_removal_action("member", "member"), 1).allowed
        );
    }

    #[test]
    fn lease_tokens_are_only_stored_as_digests() {
        assert_ne!(token_hash("secret"), "secret");
        assert_eq!(token_hash("secret"), token_hash("secret"));
    }

    #[test]
    fn shared_chat_rejects_clients_below_the_protocol_floor() {
        let mut headers = HeaderMap::new();
        assert!(matches!(
            require_shared_chat_protocol(&headers),
            Err(ChatFailure::ProtocolUpgrade)
        ));
        headers.insert("x-cognia-collab-protocol", HeaderValue::from_static("1"));
        assert!(matches!(
            require_shared_chat_protocol(&headers),
            Err(ChatFailure::ProtocolUpgrade)
        ));
        headers.insert("x-cognia-collab-protocol", HeaderValue::from_static("2"));
        assert!(require_shared_chat_protocol(&headers).is_ok());
    }

    #[test]
    fn message_ownership_uses_the_stable_author() {
        let event = SessionEvent {
            id: "event".into(),
            session_id: "session".into(),
            sequence: 1,
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: "importer".into(),
            actor_label: None,
            payload: serde_json::json!({
                "messageId": "message",
                "author": {"kind":"agent", "id":"assistant"}
            }),
            created_at: 1,
            operation_id: "operation".into(),
        };
        assert!(!message_owned_by(&event, "importer"));
        let human = SessionEvent {
            payload: serde_json::json!({
                "messageId": "message",
                "author": {"kind":"human", "id":"author"}
            }),
            ..event
        };
        assert!(message_owned_by(&human, "author"));
        assert!(!message_owned_by(&human, "importer"));
    }

    #[tokio::test]
    async fn redaction_seed_does_not_block_another_sessions_egress() {
        let (state, _) = notification_fixture().await;
        let started = tokio::sync::Notify::new();
        let release = tokio::sync::Notify::new();
        let seed = state.chat_hub.redacted_set(NOTICE_ORG, "pending", async {
            started.notify_one();
            release.notified().await;
            Ok(vec!["hidden".into()])
        });
        tokio::pin!(seed);
        tokio::select! {
            _ = started.notified() => {},
            _ = &mut seed => panic!("seed did not wait"),
        }
        state.chat_hub.prune_idle();
        let event = policy_event("session", ADA, 10);
        let projected = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            state.chat_hub.project_stream_event(
                state.chat_store.as_ref(),
                NOTICE_ORG,
                event.clone(),
            ),
        )
        .await;
        release.notify_one();
        drop(seed.await.unwrap());
        let ids = state
            .chat_hub
            .redacted_set(NOTICE_ORG, "pending", async { Ok(vec!["reseeded".into()]) })
            .await
            .unwrap();
        assert_eq!(*ids, HashSet::from(["hidden".to_owned()]));
        assert_eq!(
            projected
                .expect("another session's seed blocked egress")
                .unwrap(),
            event
        );
    }

    #[tokio::test]
    async fn redaction_prune_evicts_idle_sessions_but_keeps_subscribers_and_pending_seeds() {
        let (state, _) = notification_fixture().await;
        let active = state.chat_hub.channels.subscribe(&"active".to_owned());
        for session in ["active", "idle"] {
            drop(
                state
                    .chat_hub
                    .redacted_set(NOTICE_ORG, session, async { Ok(vec!["cached".into()]) })
                    .await
                    .unwrap(),
            );
        }
        let pending = state
            .chat_hub
            .redacted_set(NOTICE_ORG, "pending", async { Ok(vec!["pending".into()]) })
            .await
            .unwrap();
        state.chat_hub.prune_idle();
        drop(pending);
        for (session, expected) in [
            ("active", vec!["cached"]),
            ("idle", vec!["reseeded"]),
            ("pending", vec!["pending"]),
        ] {
            let ids = state
                .chat_hub
                .redacted_set(NOTICE_ORG, session, async { Ok(vec!["reseeded".into()]) })
                .await
                .unwrap();
            assert_eq!(
                *ids,
                expected.into_iter().map(str::to_owned).collect(),
                "{session}"
            );
        }
        drop(active);
        state.chat_hub.prune_idle();
        let ids = state
            .chat_hub
            .redacted_set(NOTICE_ORG, "active", async { Ok(vec!["reseeded".into()]) })
            .await
            .unwrap();
        assert_eq!(*ids, HashSet::from(["reseeded".to_owned()]));
    }

    #[tokio::test]
    async fn redaction_history_reads_the_store_independently_of_the_stream_cache() {
        let (state, grant) = notification_fixture().await;
        assert!(state
            .chat_hub
            .redacted_snapshot(state.chat_store.as_ref(), NOTICE_ORG, "session")
            .await
            .unwrap()
            .is_empty());
        let original = NewSessionEvent {
            tool_detail_revision: None,
            id: "created".into(),
            org_id: NOTICE_ORG.into(),
            workspace_id: "workspace".into(),
            session_id: "session".into(),
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: ADA.into(),
            actor_label: None,
            payload: serde_json::json!({"messageId":"secret","parts":[{"type":"text","text":"raw"}]}),
            now: 2,
            operation_id: "created".into(),
        };
        state
            .chat_store
            .append_session_event(original.clone())
            .await
            .unwrap();
        let mut redaction = original;
        redaction.id = "redact".into();
        redaction.operation_id = "redact".into();
        redaction.kind = "message.redacted".into();
        redaction.payload = serde_json::json!({"targetMessageId":"secret"});
        state
            .chat_store
            .append_session_event(redaction)
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("authorization", grant(ADA).parse().unwrap());
        headers.insert("x-cognia-collab-protocol", "2".parse().unwrap());
        let Json(events) = list_events(
            State(state),
            Path((NOTICE_ORG.into(), "session".into())),
            headers,
            Query(EventQuery {
                after_sequence: 0,
                limit: Some(1),
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            events[0].payload,
            serde_json::json!({"messageId":"secret","redacted":true})
        );
    }

    #[tokio::test]
    async fn stream_projection_hides_queued_corrections_and_pre_redaction_replays() {
        let (state, grant) = notification_fixture().await;
        let original = state.chat_store.append_session_event(NewSessionEvent {
            tool_detail_revision: None,
id: "created".into(), org_id: NOTICE_ORG.into(), workspace_id: "workspace".into(),
            session_id: "session".into(), kind: "message.created".into(), actor_kind: "agent".into(),
            actor_id: "run:run".into(), actor_label: None,
            payload: serde_json::json!({"messageId":"secret","parts":[{"type":"text","text":"raw original"}]}),
            now: 2, operation_id: "created".into(),
        }).await.unwrap();
        let before = state
            .chat_hub
            .project_stream_event(state.chat_store.as_ref(), NOTICE_ORG, original.clone())
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_string(&before).unwrap(),
            serde_json::to_string(&original).unwrap()
        );
        let mut receiver = state.chat_hub.channels.subscribe(&"session".to_owned());
        let mut headers = HeaderMap::new();
        headers.insert("authorization", grant(ADA).parse().unwrap());
        headers.insert("x-cognia-collab-protocol", "2".parse().unwrap());
        let _ = append_event(
            State(state.clone()),
            Path((NOTICE_ORG.into(), "session".into())),
            headers.clone(),
            Json(AppendEventBody {
                id: None,
                kind: "message.redacted".into(),
                payload: serde_json::json!({"targetMessageId":"secret"}),
                operation_id: "redact".into(),
                actor_label: None,
            }),
        )
        .await
        .unwrap();
        // Leave the redaction queued: egress must consult the hub, not what this receiver has seen.
        let mut correction = original.clone();
        correction.kind = "message.corrected".into();
        correction.payload = serde_json::json!({"targetMessageId":"secret","parts":[{"type":"text","text":"raw correction"}]});
        state
            .chat_hub
            .publish(NOTICE_ORG, correction.clone());
        let projected = state
            .chat_hub
            .project_stream_event(state.chat_store.as_ref(), NOTICE_ORG, correction)
            .await
            .unwrap();
        assert_eq!(
            projected.payload,
            serde_json::json!({"targetMessageId":"secret","redacted":true})
        );
        let replay = state
            .chat_hub
            .project_stream_event(state.chat_store.as_ref(), NOTICE_ORG, original.clone())
            .await
            .unwrap();
        assert_eq!(
            replay.payload,
            serde_json::json!({"messageId":"secret","redacted":true})
        );
        // A fresh hub seeds persisted tombstones, including events queued before redaction.
        let restarted = hub()
            .project_stream_event(state.chat_store.as_ref(), NOTICE_ORG, original)
            .await
            .unwrap();
        assert_eq!(restarted.payload, replay.payload);
        let Json(history) = list_events(
            State(state.clone()),
            Path((NOTICE_ORG.into(), "session".into())),
            headers,
            Query(EventQuery {
                after_sequence: 0,
                limit: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(history[0].payload, replay.payload);
        assert_eq!(receiver.try_recv().unwrap().kind, "message.redacted");
    }

    #[tokio::test]
    async fn redacted_correction_routes_return_conflict_for_members_and_runs() {
        use axum::{
            body::{to_bytes, Body},
            http::Request,
        };
        use tower::ServiceExt;
        for run in [false, true] {
            let (state, grant) = notification_fixture().await;
            state
                .chat_store
                .acquire_run_lease(NewChatRunLease {
                    id: "lease".into(),
                    org_id: NOTICE_ORG.into(),
                    workspace_id: "workspace".into(),
                    session_id: "session".into(),
                    run_id: "run".into(),
                    holder_user_id: ADA.into(),
                    holder_device_id: "device".into(),
                    token_hash: token_hash("token"),
                    token_expires_at: 100,
                    heartbeat_expires_at: 100,
                    now: 2,
                    operation_id: "lease".into(),
                })
                .await
                .unwrap();
            state
                .chat_store
                .append_session_event(NewSessionEvent {
                    tool_detail_revision: None,
                    id: "created".into(),
                    org_id: NOTICE_ORG.into(),
                    workspace_id: "workspace".into(),
                    session_id: "session".into(),
                    kind: "message.created".into(),
                    actor_kind: if run { "agent" } else { "human" }.into(),
                    actor_id: if run { "run:run" } else { ADA }.into(),
                    actor_label: None,
                    payload: serde_json::json!({"messageId":"secret","parts":[]}),
                    now: 3,
                    operation_id: "created".into(),
                })
                .await
                .unwrap();
            let app = routes().with_state(state.clone());
            let request = |suffix: &str, kind: &str, operation: &str| {
                Request::builder().method("POST")
                .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/{suffix}"))
                .header("authorization", grant(ADA)).header("x-cognia-collab-protocol", "2")
                .header("x-cognia-run-token", "token").header("content-type", "application/json")
                .body(Body::from(serde_json::json!({"kind":kind,"operationId":operation,"payload":{"targetMessageId":"secret","parts":[{"type":"text","text":"raw"}]}}).to_string())).unwrap()
            };
            assert_eq!(
                app.clone()
                    .oneshot(request("events", "message.redacted", "redact"))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::CREATED
            );
            assert!(state.chat_hub.redacted.lock().is_empty());
            assert!(state.chat_hub.channels.is_empty());
            let response = app
                .oneshot(request(
                    if run { "runs/run/events" } else { "events" },
                    "message.corrected",
                    "correct",
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT, "run={run}");
            let body: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            assert_eq!(body["authoritative"]["reason"], "message_redacted");
            assert_eq!(
                state
                    .chat_store
                    .list_session_events(NOTICE_ORG, "session", 0, 100)
                    .await
                    .unwrap()
                    .len(),
                2
            );
        }
    }

    async fn live_fixture() -> (AppState, impl Fn(&str) -> String) {
        let (state, grant) = notification_fixture().await;
        state
            .chat_store
            .acquire_run_lease(NewChatRunLease {
                id: "lease".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                run_id: "run".into(),
                holder_user_id: ADA.into(),
                holder_device_id: "device".into(),
                token_hash: token_hash("token"),
                token_expires_at: 100,
                heartbeat_expires_at: 100,
                now: 2,
                operation_id: "lease".into(),
            })
            .await
            .unwrap();
        state
            .chat_store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: "created".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: "message.created".into(),
                actor_kind: "agent".into(),
                actor_id: "run:run".into(),
                actor_label: None,
                payload: serde_json::json!({"messageId":"reply","parts":[]}),
                now: 3,
                operation_id: "created".into(),
            })
            .await
            .unwrap();
        (state, grant)
    }

    fn live_frame() -> serde_json::Value {
        serde_json::json!({"sessionId":"session","messageId":"reply","replyTo":"question",
            "seq":1,"base":0,"keyframe":true,"state":"streaming","parts":[]})
    }

    async fn live_request(
        state: &AppState,
        frame: serde_json::Value,
        revision: u64,
        token: Option<&str>,
    ) -> Response {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let mut request = Request::builder()
            .method("POST")
            .uri(format!(
                "/v1/orgs/{NOTICE_ORG}/chat-sessions/session/runs/run/live"
            ))
            .header("x-cognia-collab-protocol", "2")
            .header("content-type", "application/json");
        if let Some(token) = token {
            request = request.header("x-cognia-run-token", token);
        }
        routes()
            .with_state(state.clone())
            .oneshot(
                request
                    .body(Body::from(
                        serde_json::json!({"frame":frame,"toolDetailRevision":revision})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn live_route_broadcasts_without_persisting() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, _) = live_fixture().await;
        let mut live = state
            .chat_hub
            .live_channels
            .subscribe(&"session".to_owned());
        let app = routes().with_state(state.clone());
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!(
                        "/v1/orgs/{NOTICE_ORG}/chat-sessions/session/runs/run/live"
                    ))
                    .header("x-cognia-collab-protocol", "2")
                    .header("x-cognia-run-token", "token")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"frame":{
                "sessionId":"session","messageId":"reply","replyTo":"question",
                "seq":1,"base":0,"keyframe":true,"state":"streaming","parts":[]
            },"toolDetailRevision":0})
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(live.try_recv().unwrap(), live_frame());
        assert_eq!(
            state
                .chat_store
                .list_session_events(NOTICE_ORG, "session", 0, 100)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn transcript_live_frame_v1_contract() {
        let contract: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/transcript-live-frame-v1.json"
        ))
        .unwrap();
        assert_eq!(contract["maxIdLength"], TRANSCRIPT_LIVE_MAX_ID);
        assert_eq!(contract["maxFrameBytes"], TRANSCRIPT_LIVE_MAX_BYTES);
        for (index, frame) in contract["valid"].as_array().unwrap().iter().enumerate() {
            assert!(is_live_frame(frame), "rejected valid frame {index}");
        }
        for case in contract["invalid"].as_array().unwrap() {
            assert!(!is_live_frame(&case["frame"]), "accepted {}", case["why"]);
        }
    }

    #[test]
    fn live_shape_matches_the_codec_constraints() {
        assert!(is_live_frame(&live_frame()));
        for (key, value) in [
            ("sessionId", serde_json::json!("")),
            ("messageId", serde_json::json!("a".repeat(257))),
            ("replyTo", serde_json::json!(null)),
            ("seq", serde_json::json!(0)),
            ("seq", serde_json::json!(1.5)),
            ("base", serde_json::json!(-1)),
            ("seq", serde_json::json!(9_007_199_254_740_992_u64)),
            ("keyframe", serde_json::json!("yes")),
            ("base", serde_json::json!(1)),
            ("state", serde_json::json!("other")),
            ("parts", serde_json::json!([[]])),
            ("parts", serde_json::json!([null])),
            ("afterRevision", serde_json::json!(0)),
        ] {
            let mut frame = live_frame();
            frame[key] = value;
            assert!(!is_live_frame(&frame), "{frame}");
        }
        let mut frame = live_frame();
        frame["state"] = serde_json::json!("settled");
        frame["afterRevision"] = serde_json::json!(0);
        assert!(is_live_frame(&frame));
        // A reply too large for a final keyframe settles on a patch.
        frame["keyframe"] = serde_json::json!(false);
        assert!(is_live_frame(&frame));
        frame["extend"] = serde_json::json!("end");
        assert!(is_live_frame(&frame));
        frame["extend"] = serde_json::json!("");
        assert!(!is_live_frame(&frame));
        frame.as_object_mut().unwrap().remove("extend");
        frame["keyframe"] = serde_json::json!(true);
        frame["extend"] = serde_json::json!("end");
        assert!(!is_live_frame(&frame));
        frame.as_object_mut().unwrap().remove("extend");
        frame["afterRevision"] = serde_json::json!(-1);
        assert!(!is_live_frame(&frame));
        frame = live_frame();
        frame["state"] = serde_json::json!("reset");
        assert!(is_live_frame(&frame));
        frame["parts"] = serde_json::json!([{}]);
        assert!(!is_live_frame(&frame));
    }

    #[tokio::test]
    async fn live_route_refuses_bad_identity_shape_target_and_redaction() {
        use axum::body::to_bytes;
        let (mut state, _) = live_fixture().await;
        for token in [None, Some("wrong")] {
            assert!(live_request(&state, live_frame(), 0, token)
                .await
                .status()
                .is_client_error());
        }
        for (key, value, expected) in [
            (
                "sessionId",
                serde_json::json!("foreign"),
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
            (
                "seq",
                serde_json::json!(0),
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
            (
                "messageId",
                serde_json::json!("unknown"),
                StatusCode::NOT_FOUND,
            ),
            (
                "parts",
                serde_json::json!([{"text":"a".repeat(MAX_LIVE_BODY_BYTES)}]),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
        ] {
            let mut frame = live_frame();
            frame[key] = value;
            assert_eq!(
                live_request(&state, frame, 0, Some("token")).await.status(),
                expected
            );
        }
        let mut foreign = state
            .chat_store
            .get_message_event(NOTICE_ORG, "session", "reply")
            .await
            .unwrap();
        foreign.id = "foreign".into();
        foreign.operation_id = "foreign".into();
        foreign.actor_id = "run:other".into();
        foreign.payload["messageId"] = serde_json::json!("foreign");
        state
            .chat_store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: foreign.id,
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: foreign.kind,
                actor_kind: foreign.actor_kind,
                actor_id: foreign.actor_id,
                actor_label: None,
                payload: foreign.payload,
                now: 4,
                operation_id: foreign.operation_id,
            })
            .await
            .unwrap();
        let mut frame = live_frame();
        frame["messageId"] = serde_json::json!("foreign");
        assert_eq!(
            live_request(&state, frame, 0, Some("token")).await.status(),
            StatusCode::FORBIDDEN
        );
        state.now = Arc::new(|| 101);
        assert!(live_request(&state, live_frame(), 0, Some("token"))
            .await
            .status()
            .is_client_error());
        state.now = Arc::new(|| 10);
        state
            .chat_store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: "redact".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: "message.redacted".into(),
                actor_kind: "human".into(),
                actor_id: ADA.into(),
                actor_label: None,
                payload: serde_json::json!({"targetMessageId":"reply"}),
                now: 5,
                operation_id: "redact".into(),
            })
            .await
            .unwrap();
        let response = live_request(&state, live_frame(), 0, Some("token")).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            body,
            serde_json::json!({"error":"conflict","authoritative":{"reason":"message_redacted"}})
        );
    }

    #[tokio::test]
    async fn tool_detail_patch_is_revisioned_authorized_and_broadcast() {
        use axum::{
            body::{to_bytes, Body},
            http::Request,
        };
        use tower::ServiceExt;
        let (state, grant) = live_fixture().await;
        state
            .chat_store
            .put_member(
                NOTICE_ORG,
                "session",
                "workspace",
                BOB,
                SessionRole::Member,
                false,
                false,
                ADA,
                4,
            )
            .await
            .unwrap();
        let initial = state
            .chat_store
            .admin_session(NOTICE_ORG, "session")
            .await
            .unwrap();
        assert_eq!(initial.tool_detail, crate::chat::ToolDetail::Summary);
        assert_eq!(initial.tool_detail_revision, 0);
        let mut events = state.chat_hub.channels.subscribe(&"session".to_owned());
        let app = routes().with_state(state.clone());
        let request = |user: &str, detail: &str, operation: &str, revision: i64| {
            Request::builder().method("PATCH")
            .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session"))
            .header("authorization",grant(user)).header("x-cognia-collab-protocol","2").header("content-type","application/json")
            .body(Body::from(serde_json::json!({"toolDetail":detail,"operationId":operation,"baseRevision":revision}).to_string())).unwrap()
        };
        assert_eq!(
            app.clone()
                .oneshot(request(BOB, "full", "refused", initial.revision))
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        let response = app
            .clone()
            .oneshot(request(ADA, "full", "full", initial.revision))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let full: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(full["toolDetail"], "full");
        assert_eq!(full["toolDetailRevision"], 1);
        assert_eq!(full["policyRevision"], initial.policy_revision + 1);
        assert_eq!(events.try_recv().unwrap().kind, "member.updated");
        let response = live_request(&state, live_frame(), 0, Some("token")).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let stale: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            stale,
            serde_json::json!({"error":"conflict","authoritative":{"reason":"tool_detail_stale","toolDetail":"full","toolDetailRevision":1}})
        );
        assert_eq!(
            live_request(&state, live_frame(), 1, Some("token"))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        let unchanged = app
            .clone()
            .oneshot(request(
                ADA,
                "full",
                "same",
                full["revision"].as_i64().unwrap(),
            ))
            .await
            .unwrap();
        assert_eq!(unchanged.status(), StatusCode::OK);
        assert!(events.try_recv().is_err());
        let unchanged: serde_json::Value =
            serde_json::from_slice(&to_bytes(unchanged.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(unchanged, full);
        // A maintainer can downgrade, and a cached run-message id still cannot bypass the revision.
        state
            .store
            .set_workspace_member(
                NOTICE_ORG,
                "workspace",
                BOB,
                WorkspaceRole::Maintainer,
                revocation_context(),
            )
            .await
            .unwrap();
        state
            .chat_store
            .put_member(
                NOTICE_ORG,
                "session",
                "workspace",
                BOB,
                SessionRole::Maintainer,
                false,
                false,
                ADA,
                6,
            )
            .await
            .unwrap();
        assert_eq!(
            app.oneshot(request(
                BOB,
                "summary",
                "summary",
                full["revision"].as_i64().unwrap()
            ))
            .await
            .unwrap()
            .status(),
            StatusCode::OK
        );
        assert_eq!(
            state
                .chat_store
                .admin_session(NOTICE_ORG, "session")
                .await
                .unwrap()
                .tool_detail_revision,
            2
        );
    }

    #[tokio::test]
    async fn room_settings_patch_is_managed_revisioned_and_broadcast() {
        use axum::{
            body::{to_bytes, Body},
            http::Request,
        };
        use tower::ServiceExt;
        let (state, grant) = live_fixture().await;
        state
            .chat_store
            .put_member(
                NOTICE_ORG, "session", "workspace", BOB, SessionRole::Member, false, false, ADA, 4,
            )
            .await
            .unwrap();
        let initial = state
            .chat_store
            .admin_session(NOTICE_ORG, "session")
            .await
            .unwrap();
        // What a room did before it had a setting.
        assert_eq!(initial.reply_mode, crate::chat::RoomReplyMode::MentionOnly);
        assert_eq!(initial.room_instructions, "");
        assert_eq!(initial.room_settings_revision, 0);
        let mut events = state.chat_hub.channels.subscribe(&"session".to_owned());
        let app = routes().with_state(state.clone());
        let request = |user: &str, body: serde_json::Value| {
            Request::builder()
                .method("PATCH")
                .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session"))
                .header("authorization", grant(user))
                .header("x-cognia-collab-protocol", "2")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let read = |response: Response| async move {
            serde_json::from_slice::<serde_json::Value>(
                &to_bytes(response.into_body(), usize::MAX).await.unwrap(),
            )
            .unwrap()
        };
        // A member reads the settings; only an owner or maintainer changes them.
        assert_eq!(
            app.clone()
                .oneshot(request(BOB, serde_json::json!({"replyMode":"auto","operationId":"refused","baseRevision":initial.revision})))
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        // Room settings travel on their own.
        assert_eq!(
            app.clone()
                .oneshot(request(ADA, serde_json::json!({"replyMode":"auto","title":"New","operationId":"mixed","baseRevision":initial.revision})))
                .await
                .unwrap()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            app.clone()
                .oneshot(request(ADA, serde_json::json!({"roomInstructions":"x".repeat(crate::chat::MAX_ROOM_INSTRUCTIONS_CHARS + 1),"operationId":"long","baseRevision":initial.revision})))
                .await
                .unwrap()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            app.clone()
                .oneshot(request(ADA, serde_json::json!({"replyMode":"loud","operationId":"unknown","baseRevision":initial.revision})))
                .await
                .unwrap()
                .status()
                .is_client_error(),
            true
        );
        let response = app
            .clone()
            .oneshot(request(ADA, serde_json::json!({"replyMode":"auto","roomInstructions":"  Answer in English.  ","operationId":"auto","baseRevision":initial.revision})))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let auto = read(response).await;
        assert_eq!(auto["replyMode"], "auto");
        assert_eq!(auto["roomInstructions"], "Answer in English.");
        assert_eq!(auto["roomSettingsRevision"], 1);
        assert_eq!(auto["revision"], initial.revision + 1);
        // Who may do what is unchanged.
        assert_eq!(auto["policyRevision"], initial.policy_revision);
        let pulse = events.try_recv().unwrap();
        assert_eq!(pulse.kind, "session.updated");
        assert_eq!(pulse.sequence, 0);
        assert_eq!(pulse.payload["roomSettingsRevision"], 1);
        // The same operation again is the same answer, and no second pulse.
        let replay = app
            .clone()
            .oneshot(request(ADA, serde_json::json!({"replyMode":"auto","operationId":"auto","baseRevision":initial.revision})))
            .await
            .unwrap();
        assert_eq!(read(replay).await, auto);
        assert!(events.try_recv().is_err());
        // A stale base revision is a conflict carrying the authoritative row.
        let stale = app
            .clone()
            .oneshot(request(ADA, serde_json::json!({"replyMode":"asleep","operationId":"stale","baseRevision":initial.revision})))
            .await
            .unwrap();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        assert_eq!(read(stale).await["authoritative"]["replyMode"], "auto");
        // No change, no bump, no pulse.
        let unchanged = app
            .clone()
            .oneshot(request(ADA, serde_json::json!({"replyMode":"auto","operationId":"same","baseRevision":auto["revision"]})))
            .await
            .unwrap();
        assert_eq!(read(unchanged).await, auto);
        assert!(events.try_recv().is_err());
        // A maintainer changes them too.
        state
            .store
            .set_workspace_member(NOTICE_ORG, "workspace", BOB, WorkspaceRole::Maintainer, revocation_context())
            .await
            .unwrap();
        state
            .chat_store
            .put_member(
                NOTICE_ORG, "session", "workspace", BOB, SessionRole::Maintainer, false, false, ADA, 6,
            )
            .await
            .unwrap();
        let response = app
            .oneshot(request(BOB, serde_json::json!({"replyMode":"asleep","operationId":"asleep","baseRevision":auto["revision"]})))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let asleep = read(response).await;
        assert_eq!(asleep["replyMode"], "asleep");
        assert_eq!(asleep["roomInstructions"], "Answer in English.");
        assert_eq!(asleep["roomSettingsRevision"], 2);
    }

    #[tokio::test]
    async fn an_asleep_room_refuses_ai_requests_and_audits_every_silenced_turn() {
        use axum::{
            body::{to_bytes, Body},
            http::Request,
        };
        use tower::ServiceExt;
        let (state, grant) = live_fixture().await;
        let app = routes().with_state(state.clone());
        let post = |message_id: &str, operation: &str| {
            Request::builder()
                .method("POST")
                .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/events"))
                .header("authorization", grant(ADA))
                .header("x-cognia-collab-protocol", "2")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::json!({"kind":"message.created","operationId":operation,
                    "payload":{"messageId":message_id,"role":"user","parts":[{"type":"text","text":"hello"}]}}).to_string()))
                .unwrap()
        };
        let request_ai = |message_id: &str, operation: &str| {
            Request::builder()
                .method("POST")
                .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/queue"))
                .header("authorization", grant(ADA))
                .header("x-cognia-collab-protocol", "2")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::json!({"payload":{"messageId":message_id},"operationId":operation}).to_string()))
                .unwrap()
        };
        let silences = || async {
            state
                .store
                .list_authorization_audit(NOTICE_ORG, 500)
                .await
                .unwrap()
                .into_iter()
                .filter(|event| event.action == crate::chat::ROOM_SILENCE_AUDIT_ACTION)
                .collect::<Vec<_>>()
        };
        // Awake: a turn leaves no verdict.
        assert_eq!(app.clone().oneshot(post("awake", "awake")).await.unwrap().status(), StatusCode::CREATED);
        assert!(silences().await.is_empty());

        let session = state.chat_store.admin_session(NOTICE_ORG, "session").await.unwrap();
        state
            .chat_store
            .patch_room_settings(
                NOTICE_ORG, "session", Some(crate::chat::RoomReplyMode::Asleep), None, ADA, "sleep", session.revision, 11,
            )
            .await
            .unwrap();

        // Asleep: the turn is stored, and its silence is audited once,
        // however often the post is retried.
        assert_eq!(app.clone().oneshot(post("quiet", "quiet")).await.unwrap().status(), StatusCode::CREATED);
        assert_eq!(app.clone().oneshot(post("quiet", "quiet")).await.unwrap().status(), StatusCode::CREATED);
        let verdicts = silences().await;
        assert_eq!(verdicts.len(), 1);
        assert_eq!(verdicts[0].reason, "reply_mode_asleep");
        assert_eq!(verdicts[0].actor_user_id, ADA);
        assert_eq!(verdicts[0].source["resourceId"], "session");
        assert_eq!(verdicts[0].source["messageId"], "quiet");
        assert_eq!(verdicts[0].source["trigger"], "message");

        // An explicit request is refused, and the refusal is a verdict too.
        let refused = app.clone().oneshot(request_ai("quiet", "ask")).await.unwrap();
        assert_eq!(refused.status(), StatusCode::CONFLICT);
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(refused.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(body["authoritative"]["reason"], "room_asleep");
        let verdicts = silences().await;
        assert_eq!(verdicts.len(), 2);
        assert!(verdicts.iter().any(|event| event.source["trigger"] == "request"));
        assert!(state
            .chat_store
            .list_run_queue(NOTICE_ORG, "session")
            .await
            .unwrap()
            .is_empty());

        // The session audit lists the verdicts with the rest.
        let audit = app
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/orgs/{NOTICE_ORG}/chat-sessions/session/audit"))
                    .header("authorization", grant(ADA))
                    .header("x-cognia-collab-protocol", "2")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(audit.status(), StatusCode::OK);
        let audit: serde_json::Value =
            serde_json::from_slice(&to_bytes(audit.into_body(), usize::MAX).await.unwrap()).unwrap();
        let listed: Vec<_> = audit
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["action"] == "room.silence")
            .collect();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|event| event["messageId"] == "quiet"));
        assert!(listed.iter().any(|event| event["trigger"] == "message"));
        assert!(listed.iter().any(|event| event["trigger"] == "request"));
        // An ordinary authorization row carries neither.
        assert!(audit
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["action"] != "room.silence")
            .all(|event| event.get("trigger").is_none() && event.get("messageId").is_none()));
    }

    #[tokio::test]
    async fn run_event_http_revision_and_cached_live_message_cannot_bypass_a_downgrade() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;
        let (state, _) = live_fixture().await;
        let app = routes().with_state(state.clone());
        let append = |kind: &str, id: &str, revision: Option<u64>| {
            let mut body = serde_json::json!({"kind":kind,"operationId":id,"payload":{"messageId":"second","targetMessageId":"second","parts":[]}});
            if let Some(revision) = revision {
                body["toolDetailRevision"] = serde_json::json!(revision);
            }
            Request::builder()
                .method("POST")
                .uri(format!(
                    "/v1/orgs/{NOTICE_ORG}/chat-sessions/session/runs/run/events"
                ))
                .header("x-cognia-collab-protocol", "2")
                .header("x-cognia-run-token", "token")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        assert_eq!(
            app.clone()
                .oneshot(append("message.created", "second", Some(0)))
                .await
                .unwrap()
                .status(),
            StatusCode::CREATED
        );
        assert_eq!(state.chat_hub.run_messages.lock().len(), 1);
        let initial = state
            .chat_store
            .admin_session(NOTICE_ORG, "session")
            .await
            .unwrap();
        let full = state
            .chat_store
            .patch_session(
                NOTICE_ORG,
                "session",
                None,
                None,
                Some((crate::chat::ToolDetail::Full, ADA)),
                "full",
                initial.revision,
                6,
            )
            .await
            .unwrap();
        state
            .chat_store
            .patch_session(
                NOTICE_ORG,
                "session",
                None,
                None,
                Some((crate::chat::ToolDetail::Summary, ADA)),
                "summary",
                full.revision,
                7,
            )
            .await
            .unwrap();
        assert_eq!(
            app.clone()
                .oneshot(append("message.corrected", "stale", Some(1)))
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            app.clone()
                .oneshot(append("message.corrected", "old-executor", None))
                .await
                .unwrap()
                .status(),
            StatusCode::CREATED
        );
        let mut frame = live_frame();
        frame["messageId"] = serde_json::json!("second");
        assert_eq!(
            live_request(&state, frame.clone(), 1, Some("token"))
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            live_request(&state, frame, 2, Some("token")).await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            app.oneshot(append("run.completed", "terminal", None))
                .await
                .unwrap()
                .status(),
            StatusCode::CREATED
        );
        assert!(state.chat_hub.run_messages.lock().is_empty());
    }

    struct SocketServer(tokio::task::JoinHandle<()>);
    impl Drop for SocketServer {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    type TestSocket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn open_live_socket(state: &AppState, v2: bool) -> (TestSocket, SocketServer) {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let ticket = state
            .chat_hub
            .issue_ticket(SocketTicket {
                org_id: NOTICE_ORG.into(),
                session_id: "session".into(),
                user_id: ADA.into(),
                expires_at: 30_010,
            })
            .await
            .unwrap();
        let app = routes().with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = SocketServer(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap()
        }));
        let mut request =
            format!("ws://{address}/v1/orgs/{NOTICE_ORG}/chat-sessions/session/stream")
                .into_client_request()
                .unwrap();
        request.headers_mut().insert(
            "sec-websocket-protocol",
            format!(
                "cognia.chat.v1, {}, {ticket}",
                if v2 { "cognia.chat.v2" } else { "unused" }
            )
            .parse()
            .unwrap(),
        );
        let (socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(
            response.headers()["sec-websocket-protocol"],
            if v2 {
                "cognia.chat.v2"
            } else {
                "cognia.chat.v1"
            }
        );
        (socket, server)
    }

    async fn socket_json(socket: &mut TestSocket) -> serde_json::Value {
        use futures_util::StreamExt;
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str(frame.to_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn v1_stays_raw_and_v2_negotiates_both_envelope_kinds() {
        use futures_util::StreamExt;
        let (state, _) = live_fixture().await;
        let (mut v1, _server1) = open_live_socket(&state, false).await;
        let (mut v2, _server2) = open_live_socket(&state, true).await;
        assert_eq!(
            live_request(&state, live_frame(), 0, Some("token"))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            socket_json(&mut v2).await,
            serde_json::json!({"type":"live","frame":live_frame()})
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), v1.next())
                .await
                .is_err()
        );
        let event = policy_event("session", ADA, 10);
        state
            .chat_hub
            .publish(NOTICE_ORG, event.clone());
        assert_eq!(
            socket_json(&mut v1).await,
            serde_json::to_value(&event).unwrap()
        );
        assert_eq!(
            socket_json(&mut v2).await,
            serde_json::json!({"type":"event","event":event})
        );
    }

    struct LoopSocket {
        incoming: tokio::sync::mpsc::UnboundedReceiver<Result<Message, axum::Error>>,
        outgoing: tokio::sync::mpsc::UnboundedSender<Message>,
    }
    impl futures_util::Stream for LoopSocket {
        type Item = Result<Message, axum::Error>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            self.incoming.poll_recv(cx)
        }
    }
    impl futures_util::Sink<Message> for LoopSocket {
        type Error = axum::Error;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn start_send(self: std::pin::Pin<&mut Self>, message: Message) -> Result<(), Self::Error> {
            self.outgoing.send(message).map_err(axum::Error::new)
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
    }
    struct LoopClient {
        _incoming: tokio::sync::mpsc::UnboundedSender<Result<Message, axum::Error>>,
        outgoing: tokio::sync::mpsc::UnboundedReceiver<Message>,
    }

    // A peer that never accepts a send, but can still be closed by the server.
    struct StalledSocket {
        sending: Arc<tokio::sync::Notify>,
        closed: Arc<std::sync::atomic::AtomicBool>,
    }
    impl futures_util::Stream for StalledSocket {
        type Item = Result<Message, axum::Error>;
        fn poll_next(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            std::task::Poll::Pending
        }
    }
    impl futures_util::Sink<Message> for StalledSocket {
        type Error = axum::Error;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            self.sending.notify_one();
            std::task::Poll::Pending
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            panic!("a stalled sink is never ready")
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
            std::task::Poll::Ready(Ok(()))
        }
    }

    async fn stalled_send_does_not_block_session_and_closes(live: bool) {
        let (state, _) = live_fixture().await;
        let sending = Arc::new(tokio::sync::Notify::new());
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let socket = StalledSocket {
            sending: sending.clone(),
            closed: closed.clone(),
        };
        let events = state.chat_hub.channels.subscribe(&"session".to_owned());
        let frames = live.then(|| {
            state
                .chat_hub
                .live_channels
                .subscribe(&"session".to_owned())
        });
        let mut stalled = SocketServer(tokio::spawn(stream_loop_with_live(
            socket,
            state.clone(),
            SocketTicket {
                org_id: NOTICE_ORG.into(),
                session_id: "session".into(),
                user_id: ADA.into(),
                expires_at: 30_010,
            },
            events,
            frames,
        )));
        let event = state
            .chat_store
            .list_session_events(NOTICE_ORG, "session", 0, 100)
            .await
            .unwrap()
            .remove(0);
        if live {
            state
                .chat_hub
                .live_channels
                .publish(&"session".to_owned(), live_frame());
        } else {
            state
                .chat_hub
                .publish(NOTICE_ORG, event.clone());
        }
        tokio::time::timeout(std::time::Duration::from_secs(1), sending.notified())
            .await
            .expect("stalled socket must start sending");

        // All three operations must finish while the first send is still pending.
        let (mut healthy, start, _server) = gated_loop_socket(&state, true);
        start.notify_one();
        state
            .chat_hub
            .live_channels
            .publish(&"session".to_owned(), live_frame());
        assert_eq!(loop_json(&mut healthy).await["type"], "live");
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            state.chat_hub.project_stream_event(
                state.chat_store.as_ref(),
                NOTICE_ORG,
                event.clone(),
            ),
        )
        .await
        .expect("stalled send must not block stored projection")
        .unwrap();
        let redaction = state
            .chat_store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: "redact".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: "message.redacted".into(),
                actor_kind: "human".into(),
                actor_id: ADA.into(),
                actor_label: None,
                payload: serde_json::json!({"targetMessageId":"reply"}),
                now: 5,
                operation_id: "redact".into(),
            })
            .await
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            state
                .chat_hub
                .broadcast_event(state.chat_store.as_ref(), NOTICE_ORG, redaction),
        )
        .await
        .expect("stalled send must not block redaction broadcast")
        .unwrap();
        assert_eq!(
            loop_json(&mut healthy).await["event"]["kind"],
            "message.redacted"
        );
        let projected = state
            .chat_hub
            .project_stream_event(state.chat_store.as_ref(), NOTICE_ORG, event)
            .await
            .unwrap();
        assert_eq!(
            projected.payload,
            serde_json::json!({"messageId":"reply","redacted":true})
        );
        assert!(
            !stalled.0.is_finished(),
            "other sockets must progress before the timeout"
        );
        tokio::time::timeout(std::time::Duration::from_secs(6), &mut stalled.0)
            .await
            .expect("stalled socket must time out")
            .unwrap();
        assert!(
            closed.load(std::sync::atomic::Ordering::SeqCst),
            "timed-out socket must close"
        );
    }

    #[tokio::test]
    async fn stalled_live_send_does_not_block_session_and_closes() {
        stalled_send_does_not_block_session_and_closes(true).await;
    }

    #[tokio::test]
    async fn stalled_event_send_does_not_block_session_and_closes() {
        stalled_send_does_not_block_session_and_closes(false).await;
    }

    async fn loop_json(client: &mut LoopClient) -> serde_json::Value {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), client.outgoing.recv())
            .await
            .unwrap()
            .unwrap();
        match frame {
            Message::Text(text) => serde_json::from_str(&text).unwrap(),
            other => panic!("expected text, got {other:?}"),
        }
    }
    fn gated_loop_socket(
        state: &AppState,
        v2: bool,
    ) -> (LoopClient, Arc<tokio::sync::Notify>, SocketServer) {
        let (input_tx, input_rx) = tokio::sync::mpsc::unbounded_channel();
        let (output_tx, output_rx) = tokio::sync::mpsc::unbounded_channel();
        let start = Arc::new(tokio::sync::Notify::new());
        let gate = start.clone();
        let state = state.clone();
        let events = state.chat_hub.channels.subscribe(&"session".to_owned());
        let live = v2.then(|| {
            state
                .chat_hub
                .live_channels
                .subscribe(&"session".to_owned())
        });
        let task = SocketServer(tokio::spawn(async move {
            gate.notified().await;
            stream_loop_with_live(
                LoopSocket {
                    incoming: input_rx,
                    outgoing: output_tx,
                },
                state,
                SocketTicket {
                    org_id: NOTICE_ORG.into(),
                    session_id: "session".into(),
                    user_id: ADA.into(),
                    expires_at: 30_010,
                },
                events,
                live,
            )
            .await;
        }));
        (
            LoopClient {
                _incoming: input_tx,
                outgoing: output_rx,
            },
            start,
            task,
        )
    }

    #[tokio::test]
    async fn v1_loop_stays_raw_and_v2_loop_sends_both_envelope_kinds() {
        let (state, _) = live_fixture().await;
        let (mut v1, start1, _task1) = gated_loop_socket(&state, false);
        let (mut v2, start2, _task2) = gated_loop_socket(&state, true);
        start1.notify_one();
        start2.notify_one();
        state
            .chat_hub
            .live_channels
            .publish(&"session".to_owned(), live_frame());
        assert_eq!(
            loop_json(&mut v2).await,
            serde_json::json!({"type":"live","frame":live_frame()})
        );
        let event = policy_event("session", ADA, 10);
        state
            .chat_hub
            .publish(NOTICE_ORG, event.clone());
        assert_eq!(
            loop_json(&mut v1).await,
            serde_json::to_value(&event).unwrap()
        );
        assert_eq!(
            loop_json(&mut v2).await,
            serde_json::json!({"type":"event","event":event})
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), v1.outgoing.recv())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn queued_live_is_dropped_before_the_socket_consumes_redaction() {
        let (state, _) = live_fixture().await;
        let (mut socket, start, _server) = gated_loop_socket(&state, true);
        assert!(state
            .chat_hub
            .redacted_snapshot(state.chat_store.as_ref(), NOTICE_ORG, "session")
            .await
            .unwrap()
            .is_empty());
        state
            .chat_hub
            .live_channels
            .publish(&"session".to_owned(), live_frame());
        let redaction = state
            .chat_store
            .append_session_event(NewSessionEvent {
                tool_detail_revision: None,
                id: "redact".into(),
                org_id: NOTICE_ORG.into(),
                workspace_id: "workspace".into(),
                session_id: "session".into(),
                kind: "message.redacted".into(),
                actor_kind: "human".into(),
                actor_id: ADA.into(),
                actor_label: None,
                payload: serde_json::json!({"targetMessageId":"reply"}),
                now: 5,
                operation_id: "redact".into(),
            })
            .await
            .unwrap();
        state
            .chat_hub
            .broadcast_event(state.chat_store.as_ref(), NOTICE_ORG, redaction.clone())
            .await
            .unwrap();
        start.notify_one();
        assert_eq!(
            loop_json(&mut socket).await,
            serde_json::json!({"type":"event","event":project_redacted_event(redaction, &HashSet::from(["reply".to_owned()]))})
        );
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(100),
            socket.outgoing.recv()
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn lagged_live_skips_frames_and_keeps_the_event_stream() {
        let (state, _) = live_fixture().await;
        let (mut socket, start, _server) = gated_loop_socket(&state, true);
        for seq in 1..=100 {
            let mut frame = live_frame();
            frame["seq"] = serde_json::json!(seq);
            state
                .chat_hub
                .live_channels
                .publish(&"session".to_owned(), frame);
        }
        let event = policy_event("session", ADA, 10);
        state
            .chat_hub
            .publish(NOTICE_ORG, event.clone());
        start.notify_one();
        let mut saw_event = false;
        let mut saw_latest = false;
        for _ in 0..=32 {
            let value = loop_json(&mut socket).await;
            if value["type"] == "event" {
                assert_eq!(value["event"], serde_json::to_value(&event).unwrap());
                saw_event = true;
            }
            if value["type"] == "live" && value["frame"]["seq"] == 100 {
                saw_latest = true;
            }
            if saw_event && saw_latest {
                break;
            }
        }
        assert!(saw_event && saw_latest);
        state
            .chat_hub
            .publish(NOTICE_ORG, event.clone());
        assert_eq!(
            loop_json(&mut socket).await,
            serde_json::json!({"type":"event","event":event})
        );
    }

    #[tokio::test]
    async fn revoked_live_member_is_rechecked_within_one_second_and_on_policy_events() {
        for notice in [false, true] {
            let (state, _) = live_fixture().await;
            let (mut socket, start, _server) = gated_loop_socket(&state, true);
            start.notify_one();
            state
                .chat_hub
                .live_channels
                .publish(&"session".to_owned(), live_frame());
            assert_eq!(loop_json(&mut socket).await["type"], "live");
            state
                .store
                .remove_workspace_member(NOTICE_ORG, "workspace", ADA, revocation_context())
                .await
                .unwrap();
            if notice {
                state
                    .chat_hub
                    .publish(NOTICE_ORG, policy_event("session", ADA, 11));
            }
            let timeout = if notice {
                std::time::Duration::from_millis(100)
            } else {
                std::time::Duration::from_millis(1100)
            };
            let received = tokio::time::timeout(timeout, socket.outgoing.recv())
                .await
                .expect("revoked socket must close within its standing refresh");
            assert!(received.is_none() || matches!(received, Some(Message::Close(_))));
        }
    }

    #[test]
    fn ordinary_event_projection_removes_redacted_content() {
        let events = vec![
            SessionEvent {
                id: "created".into(),
                session_id: "session".into(),
                sequence: 1,
                kind: "message.created".into(),
                actor_kind: "human".into(),
                actor_id: "author".into(),
                actor_label: None,
                payload: serde_json::json!({
                    "messageId":"secret",
                    "content":"must not escape",
                    "author":{"kind":"human","id":"author"}
                }),
                created_at: 1,
                operation_id: "create".into(),
            },
            SessionEvent {
                id: "correction".into(),
                session_id: "session".into(),
                sequence: 2,
                kind: "message.corrected".into(),
                actor_kind: "human".into(),
                actor_id: "author".into(),
                actor_label: None,
                payload: serde_json::json!({
                    "targetMessageId":"secret",
                    "content":"corrected secret"
                }),
                created_at: 2,
                operation_id: "correct".into(),
            },
        ];
        let projected = project_redacted_events(events, &HashSet::from(["secret".to_owned()]));

        assert_eq!(
            projected[0].payload,
            serde_json::json!({"messageId":"secret","redacted":true})
        );
        assert_eq!(
            projected[1].payload,
            serde_json::json!({"targetMessageId":"secret","redacted":true})
        );
    }

    #[test]
    fn sanitize_imported_message_parts_strips_reasoning_and_raw_tool_details_in_summary_mode() {
        let raw_payload = serde_json::json!({
            "messageId": "m1",
            "role": "assistant",
            "imported": true,
            "parts": [
                { "type": "reasoning", "text": "private chain of thought" },
                { "type": "source-url", "url": "https://internal.corp/secret" },
                { "type": "file", "url": "data:text/plain;base64,c2VjcmV0", "mediaType": "text/plain" },
                { "type": "file", "url": "cognia://shared-attachment/att-1", "mediaType": "image/png" },
                {
                    "type": "tool-bash",
                    "toolCallId": "c1",
                    "state": "output-error",
                    "input": {
                        "command": "cat /etc/shadow",
                        "file_path": "/etc/shadow",
                        "paths": ["src/app.ts", "/Users/alice/secret.env", "../escape.ts"],
                        "url": "https://user:pass@api.example.com/v1?token=abc"
                    },
                    "output": "raw secret stdout",
                    "result": "raw secret result",
                    "errorText": "raw stack with token=abc",
                    "providerMetadata": { "sig": "internal" }
                },
                { "type": "text", "text": "visible reply", "providerMetadata": { "x": 1 } }
            ]
        });
        let mut payload = raw_payload.clone();

        sanitize_imported_message_parts(&mut payload, crate::chat::ToolDetail::Summary);

        let parts = payload["parts"].as_array().unwrap();
        assert_eq!(parts.len(), 3);
        assert_eq!(
            parts[0],
            serde_json::json!({ "type": "file", "url": "cognia://shared-attachment/att-1", "mediaType": "image/png" })
        );
        assert_eq!(parts[1]["type"], "tool-bash");
        assert!(parts[1].get("output").is_none());
        assert!(parts[1].get("result").is_none());
        assert!(parts[1].get("errorText").is_none());
        assert!(parts[1].get("providerMetadata").is_none());
        assert_eq!(
            parts[1]["input"],
            serde_json::json!({ "paths": ["src/app.ts"] })
        );
        assert_eq!(parts[2], serde_json::json!({ "type": "text", "text": "visible reply" }));

        // Idempotent import replay still succeeds when client retries raw payload after sanitization.
        let stored_event = SessionEvent {
            id: "ev1".into(),
            session_id: "s1".into(),
            sequence: 1,
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: "owner".into(),
            actor_label: None,
            payload,
            created_at: 1,
            operation_id: "chat-import:s1:message:m1".into(),
        };
        let replay_body = AppendEventBody {
            id: None,
            kind: "message.created".into(),
            payload: raw_payload,
            operation_id: "chat-import:s1:message:m1".into(),
            actor_label: None,
        };
        assert!(is_import_replay(
            &stored_event,
            &replay_body,
            "owner",
            crate::chat::ToolDetail::Summary
        ));
    }
}
