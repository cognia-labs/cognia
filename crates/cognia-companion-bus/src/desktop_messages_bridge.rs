//! Desktop-message-mutation bridge between the Rust HTTP server and the
//! desktop webview (Phase 2 of the mobile completeness plan, mirrors
//! [`super::sync_bridge`]).
//!
//! The phone hits `POST /api/_rpc/message_update`, `_rpc/message_delete`,
//! or `_rpc/session_list` against the desktop's Rust server, but the
//! authoritative Dexie store lives in the WebView. So when the Rust handler
//! runs, it has to ask the WebView "apply this mutation / give me this
//! page", await the response, and forward it to the phone.
//!
//! # Wire protocol
//!
//! 1. Rust: emit one of three Tauri events
//!    - `companion://message-update-request` with `{ request_id, kind:
//!      "update", session_id, message_id, updates }`,
//!    - `companion://message-delete-request` with `{ request_id, kind:
//!      "delete", session_id, message_id }`,
//!    - `companion://session-list-request` with `{ request_id, kind:
//!      "session_list", limit, offset, before? }`.
//! 2. TS (`lib/companion/desktop-message-source.ts`): listen for the event,
//!    run the matching `messageRepository` / Dexie call, then invoke the
//!    Tauri command `companion_message_response` with `{ request_id,
//!    result?, error? }`.
//! 3. Rust: command resolves the matching oneshot, the HTTP handler
//!    completes with the result in its response body.
//!
//! Default timeout is 30 seconds — same as `sync_bridge` — so a slow
//! Dexie write doesn't strand the phone.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::bridge_transport::BridgeTransport;
use super::pending_bridge::{deserialize_present_result, PendingPool};

const UPDATE_EVENT: &str = "companion://message-update-request";
const DELETE_EVENT: &str = "companion://message-delete-request";
const LIST_EVENT: &str = "companion://session-list-request";
const GET_BY_SESSION_EVENT: &str = "companion://message-get-by-session-request";
const SEND_EVENT: &str = "companion://message-send-request";
const TRANSCRIPT_CAPABILITIES_EVENT: &str = "companion://transcript-capabilities-request";
const SESSION_TIMELINE_EVENT: &str = "companion://session-timeline-request";
const SESSION_TURN_MESSAGES_EVENT: &str = "companion://session-turn-messages-request";
const SESSION_MEDIA_EVENT: &str = "companion://session-media-request";
/// ADR-0222: one slice of a Dexie-backed FileSpace file (`/uploads`,
/// `/artifacts`) for a live share. Answered on the media channel, so the bytes
/// travel raw like session media.
pub const FILESPACE_ASSET_EVENT: &str = "companion://filespace-asset-request";
/// Largest slice a FileSpace asset read asks for (one share chunk).
pub const MAX_FILESPACE_ASSET_SLICE: usize = 4 * 1024 * 1024;
/// ADR-0222: one conversation's FileSpace mount table, which the file-share
/// host pulls when it needs it fresh (a grant created from a paired device,
/// a resume, maintenance). Answered on the JSON channel
/// (`companion_message_response`).
pub const FILESPACE_MOUNTS_EVENT: &str = "companion://filespace-mounts-request";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

/// Payload emitted to the WebView for a `message_update` RPC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUpdateRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub message_id: String,
    pub updates: Value,
}

/// Payload emitted to the WebView for a `message_delete` RPC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDeleteRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub message_id: String,
}

/// Payload emitted to the WebView for a `session_list` RPC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub limit: u32,
    pub offset: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<i64>,
}

/// Payload emitted to the WebView (or brain) for a FileSpace mount table.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSpaceMountsRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
}

/// Payload emitted to the WebView for a `message_get_by_session` RPC (Phase A1).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GetMessagesRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

/// Payload emitted to the WebView for a `message_send` RPC (Phase A2).
/// The TS-side handler writes a user message into the session via
/// `messageRepository.addMessage` and returns the new message id. AI reply
/// arrives asynchronously via the existing sidecar pipeline when the
/// desktop has the session open; otherwise the message sits until the
/// next session resume. See `lib/companion/desktop-message-source.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptCapabilitiesRequest {
    pub request_id: String,
    pub kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTimelineRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTurnMessagesRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub turn_key: String,
    pub revision: u64,
    pub detail_revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMediaRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub hash: String,
    pub variant: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSpaceAssetRequest {
    pub request_id: String,
    pub kind: &'static str,
    pub session_id: String,
    pub mount_id: String,
    pub source_id: String,
    pub offset: u64,
    pub length: u64,
}

/// Ceiling on one media answer, shared by both hosts.
///
/// It used to be spelled twice, in `commands.rs` and in `session_media.rs`,
/// which is how `session_media.rs` grew a 413 branch that nothing could reach.
pub const MAX_MEDIA_BYTES: usize = 10 * 1024 * 1024;

/// Build a media answer from parts, whichever transport carried them.
///
/// The desktop arrives through Tauri's raw invoke body with metadata in
/// headers; the headless bridge arrives as a typed JSON payload. They share
/// this validation and deliberately do NOT share a parser: making the JSON
/// path reuse a `tauri::ipc::Request` header reader would tie a wire format to
/// an IPC type, and header-case normalization differs between them.
///
/// An oversized body is an error rather than a drop, so the request resolves
/// and `session_media` can answer 413 instead of timing out.
pub fn media_response_from_parts(
    request_id: String,
    bytes: Vec<u8>,
    media_type: Option<String>,
    etag: Option<String>,
    error: Option<String>,
) -> Result<MediaBridgeResponse, String> {
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("missing media request id".to_string());
    }
    if bytes.len() > MAX_MEDIA_BYTES {
        return Ok(MediaBridgeResponse {
            request_id,
            bytes: Vec::new(),
            media_type: "application/octet-stream".to_string(),
            etag: None,
            error: Some("MEDIA_TOO_LARGE".to_string()),
        });
    }
    Ok(MediaBridgeResponse {
        request_id,
        bytes,
        media_type: media_type
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "application/octet-stream".to_string()),
        etag: etag.filter(|value| !value.is_empty()),
        error: error.filter(|value| !value.is_empty()),
    })
}

#[derive(Debug, Clone)]
pub struct MediaBridgeResponse {
    pub request_id: String,
    pub bytes: Vec<u8>,
    pub media_type: String,
    pub etag: Option<String>,
    pub error: Option<String>,
}

/// Generic response from the WebView. The TS-side handler always sets
/// `result` for success and leaves `error` for failure (or vice-versa);
/// both being `None` is a malformed bridge state and is reported as an
/// error.
///
/// The alias accepts the camelCase key the TS side sends verbatim over the
/// headless bridge WS (`ws_bridge::route_respond`).
#[derive(Debug, Clone, Deserialize)]
pub struct MessageBridgeResponse {
    #[serde(alias = "requestId")]
    pub request_id: String,
    #[serde(default, deserialize_with = "deserialize_present_result")]
    pub result: Option<Value>,
    pub error: Option<String>,
}

/// In-memory pool of pending requests. Each Rust HTTP handler registers a
/// oneshot receiver under its request_id, then awaits. Cancel-safe via
/// [`PendingPool`].
pub struct DesktopMessagesBridge {
    pending: PendingPool<Value>,
    pending_media: PendingPool<MediaBridgeResponse>,
}

impl DesktopMessagesBridge {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            pending: PendingPool::new(),
            pending_media: PendingPool::new(),
        })
    }

    async fn dispatch_json<P: Serialize>(
        &self,
        transport: &dyn BridgeTransport,
        event: &str,
        build_payload: impl FnOnce(String) -> P,
        timeout: Duration,
    ) -> Result<Value, String> {
        let request_guard = transport.reserve_request()?;
        let (request_id, slot, rx) = self.pending.register();
        let payload = build_payload(request_id);
        let value = serde_json::to_value(&payload)
            .map_err(|err| format!("failed to serialize {event}: {err}"))?;
        transport.emit(event, value)?;
        PendingPool::await_with_transport(
            slot,
            rx,
            timeout,
            request_guard,
            "desktop-message-response sender dropped before responding",
            "desktop-message request",
        )
        .await
    }

    async fn dispatch_media<P: Serialize>(
        &self,
        transport: &dyn BridgeTransport,
        event: &str,
        build_payload: impl FnOnce(String) -> P,
        timeout: Duration,
        dropped_msg: &str,
        timeout_prefix: &str,
    ) -> Result<MediaBridgeResponse, String> {
        let request_guard = transport.reserve_request()?;
        let (request_id, slot, rx) = self.pending_media.register();
        let payload = build_payload(request_id);
        let value = serde_json::to_value(&payload).map_err(|error| error.to_string())?;
        transport.emit(event, value)?;
        PendingPool::await_with_transport(
            slot,
            rx,
            timeout,
            request_guard,
            dropped_msg,
            timeout_prefix,
        )
        .await
    }

    /// Run a `message_update` round-trip through the bridge.
    pub async fn update_message(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        message_id: String,
        updates: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            UPDATE_EVENT,
            |request_id| MessageUpdateRequest {
                request_id,
                kind: "update",
                session_id,
                message_id,
                updates,
            },
            timeout,
        )
        .await
    }

    /// Run a `message_delete` round-trip through the bridge.
    pub async fn delete_message(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        message_id: String,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            DELETE_EVENT,
            |request_id| MessageDeleteRequest {
                request_id,
                kind: "delete",
                session_id,
                message_id,
            },
            timeout,
        )
        .await
    }

    /// Run a `session_list` round-trip through the bridge.
    pub async fn list_sessions(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        limit: u32,
        offset: u32,
        before: Option<i64>,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            LIST_EVENT,
            |request_id| SessionListRequest {
                request_id,
                kind: "session_list",
                limit,
                offset,
                before,
            },
            timeout,
        )
        .await
    }

    /// Ask the app that holds a conversation for its FileSpace mount table
    /// (ADR-0222). The answer is the `SessionMountsInput` the file-share host
    /// accepts from `file_space_sync`.
    pub async fn filespace_mounts(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            FILESPACE_MOUNTS_EVENT,
            |request_id| FileSpaceMountsRequest {
                request_id,
                kind: "filespace_mounts",
                session_id,
            },
            timeout,
        )
        .await
    }

    /// Run a `message_get_by_session` round-trip through the bridge (Phase A1).
    pub async fn get_messages_by_session(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        limit: Option<u32>,
        offset: Option<u32>,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            GET_BY_SESSION_EVENT,
            |request_id| GetMessagesRequest {
                request_id,
                kind: "message_get_by_session",
                session_id,
                limit,
                offset,
            },
            timeout,
        )
        .await
    }

    /// Run a `message_send` round-trip through the bridge (Phase A2).
    pub async fn send_message(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        content: String,
        role: Option<String>,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            SEND_EVENT,
            |request_id| SendMessageRequest {
                request_id,
                kind: "message_send",
                session_id,
                content,
                role,
            },
            timeout,
        )
        .await
    }

    pub async fn transcript_capabilities(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            TRANSCRIPT_CAPABILITIES_EVENT,
            |request_id| TranscriptCapabilitiesRequest {
                request_id,
                kind: "transcript_capabilities",
            },
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn session_timeline(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        direction: Option<String>,
        cursor: Option<String>,
        limit: Option<u32>,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            SESSION_TIMELINE_EVENT,
            |request_id| SessionTimelineRequest {
                request_id,
                kind: "session_timeline",
                session_id,
                direction,
                cursor,
                limit,
            },
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn session_turn_messages(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        turn_key: String,
        revision: u64,
        detail_revision: u64,
        cursor: Option<String>,
        limit: Option<u32>,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.dispatch_json(
            transport,
            SESSION_TURN_MESSAGES_EVENT,
            |request_id| SessionTurnMessagesRequest {
                request_id,
                kind: "session_turn_messages",
                session_id,
                turn_key,
                revision,
                detail_revision,
                cursor,
                limit,
            },
            timeout,
        )
        .await
    }

    pub async fn session_media(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        hash: String,
        variant: String,
        timeout: Duration,
    ) -> Result<MediaBridgeResponse, String> {
        self.dispatch_media(
            transport,
            SESSION_MEDIA_EVENT,
            |request_id| SessionMediaRequest {
                request_id,
                kind: "session_media",
                session_id,
                hash,
                variant,
            },
            timeout,
            "desktop media responder dropped",
            "desktop media request",
        )
        .await
    }

    /// Read one slice of a Dexie-backed FileSpace file (ADR-0222 live
    /// shares). The renderer or brain answers on the media channel with the
    /// raw bytes; a short slice means the end of the file.
    #[allow(clippy::too_many_arguments)]
    pub async fn filespace_asset(
        self: Arc<Self>,
        transport: &dyn BridgeTransport,
        session_id: String,
        mount_id: String,
        source_id: String,
        offset: u64,
        length: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, String> {
        let length = length.min(MAX_FILESPACE_ASSET_SLICE);
        let response = self
            .dispatch_media(
                transport,
                FILESPACE_ASSET_EVENT,
                |request_id| FileSpaceAssetRequest {
                    request_id,
                    kind: "filespace_asset",
                    session_id,
                    mount_id,
                    source_id,
                    offset,
                    length: length as u64,
                },
                timeout,
                "filespace asset responder dropped",
                "filespace asset request",
            )
            .await?;
        if response.bytes.len() > length {
            return Err("filespace asset answer exceeded the requested slice".to_string());
        }
        Ok(response.bytes)
    }

    /// Resolve a pending request from the WebView.  No-op if the request
    /// already timed out — the sender is gone, fire-and-forget.
    pub fn resolve(&self, response: MessageBridgeResponse) {
        let payload = match (response.result, response.error) {
            (_, Some(err)) => Err(err),
            (Some(value), None) => Ok(value),
            (None, None) => {
                Err("desktop-message-response had neither result nor error".to_string())
            }
        };
        self.pending.resolve(&response.request_id, payload);
    }

    pub fn resolve_media(&self, response: MediaBridgeResponse) {
        let request_id = response.request_id.clone();
        let result = match response.error.as_ref() {
            Some(error) => Err(error.clone()),
            None => Ok(response),
        };
        self.pending_media.resolve(&request_id, result);
    }

    /// Test-only — number of in-flight requests.
    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    #[cfg(test)]
    pub fn pending_media_count(&self) -> usize {
        self.pending_media.len()
    }
}

#[cfg(test)]
mod tests {
    use super::super::bridge_transport::test_support::RecordingBridgeTransport;
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn list_sessions_emits_camel_case_request_through_the_transport() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        let t = Arc::clone(&transport);
        let b = Arc::clone(&bridge);
        let handle = tokio::spawn(async move {
            b.list_sessions(t.as_ref(), 10, 0, None, DEFAULT_TIMEOUT)
                .await
        });
        let (channel, payload) = loop {
            if let Some(entry) = transport.last() {
                break entry;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(channel, LIST_EVENT);
        assert_eq!(payload["kind"], "session_list");
        // camelCase on the wire (requestId).
        let request_id = payload["requestId"].as_str().unwrap().to_string();
        bridge.resolve(MessageBridgeResponse {
            request_id,
            result: Some(json!({ "rows": [] })),
            error: None,
        });
        assert_eq!(handle.await.unwrap().unwrap(), json!({ "rows": [] }));
    }

    #[tokio::test]
    async fn session_timeline_emits_revision_bound_request_fields() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        let t = Arc::clone(&transport);
        let b = Arc::clone(&bridge);
        let handle = tokio::spawn(async move {
            b.session_timeline(
                t.as_ref(),
                "s1".into(),
                Some("backward".into()),
                Some("opaque".into()),
                Some(30),
                DEFAULT_TIMEOUT,
            )
            .await
        });
        let (channel, payload) = loop {
            if let Some(entry) = transport.last() {
                break entry;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(channel, SESSION_TIMELINE_EVENT);
        assert_eq!(payload["kind"], "session_timeline");
        assert_eq!(payload["sessionId"], "s1");
        assert_eq!(payload["direction"], "backward");
        assert_eq!(payload["cursor"], "opaque");
        assert_eq!(payload["limit"], 30);
        let request_id = payload["requestId"].as_str().unwrap().to_string();
        bridge.resolve(MessageBridgeResponse {
            request_id,
            result: Some(json!({ "items": [], "revision": 1, "hasMore": false })),
            error: None,
        });
        assert_eq!(
            handle.await.unwrap().unwrap(),
            json!({ "items": [], "revision": 1, "hasMore": false })
        );
    }

    #[tokio::test]
    async fn filespace_mounts_ride_the_json_channel() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        let reader = {
            let bridge = Arc::clone(&bridge);
            let transport = Arc::clone(&transport);
            tokio::spawn(async move {
                bridge
                    .filespace_mounts(transport.as_ref(), "s1".into(), Duration::from_secs(5))
                    .await
            })
        };
        let (channel, payload) = loop {
            if let Some(frame) = transport.last() {
                break frame;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(channel, FILESPACE_MOUNTS_EVENT);
        assert_eq!(payload["kind"], "filespace_mounts");
        assert_eq!(payload["sessionId"], "s1");
        bridge.resolve(MessageBridgeResponse {
            request_id: payload["requestId"].as_str().unwrap().to_string(),
            result: Some(json!({ "sessionId": "s1", "state": "active" })),
            error: None,
        });
        assert_eq!(reader.await.unwrap().unwrap()["state"], "active");
    }

    #[tokio::test]
    async fn filespace_asset_slices_ride_the_media_channel() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        let reader = {
            let bridge = Arc::clone(&bridge);
            let transport = Arc::clone(&transport);
            tokio::spawn(async move {
                bridge
                    .filespace_asset(
                        transport.as_ref(),
                        "s1".into(),
                        "uploads".into(),
                        "asset-1".into(),
                        8,
                        MAX_FILESPACE_ASSET_SLICE * 2,
                        Duration::from_secs(5),
                    )
                    .await
            })
        };
        let (channel, payload) = loop {
            if let Some(frame) = transport.last() {
                break frame;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(channel, FILESPACE_ASSET_EVENT);
        assert_eq!(payload["kind"], "filespace_asset");
        assert_eq!(payload["sessionId"], "s1");
        assert_eq!(payload["mountId"], "uploads");
        assert_eq!(payload["sourceId"], "asset-1");
        assert_eq!(payload["offset"], 8);
        assert_eq!(payload["length"], MAX_FILESPACE_ASSET_SLICE as u64, "slices are capped");
        bridge.resolve_media(MediaBridgeResponse {
            request_id: payload["requestId"].as_str().unwrap().to_string(),
            bytes: b"slice".to_vec(),
            media_type: "application/octet-stream".into(),
            etag: None,
            error: None,
        });
        assert_eq!(reader.await.unwrap().unwrap(), b"slice");
    }

    #[tokio::test]
    async fn session_media_round_trips_raw_bytes_without_json_encoding() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        let t = Arc::clone(&transport);
        let b = Arc::clone(&bridge);
        let handle = tokio::spawn(async move {
            b.session_media(
                t.as_ref(),
                "s1".into(),
                "a".repeat(64),
                "thumbnail".into(),
                DEFAULT_TIMEOUT,
            )
            .await
        });
        let (channel, payload) = loop {
            if let Some(entry) = transport.last() {
                break entry;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(channel, SESSION_MEDIA_EVENT);
        assert_eq!(payload["sessionId"], "s1");
        assert_eq!(payload["variant"], "thumbnail");
        let request_id = payload["requestId"].as_str().unwrap().to_string();
        bridge.resolve_media(MediaBridgeResponse {
            request_id,
            bytes: vec![1, 2, 3],
            media_type: "image/png".into(),
            etag: Some("etag".into()),
            error: None,
        });
        let response = handle.await.unwrap().unwrap();
        assert_eq!(response.bytes, vec![1, 2, 3]);
        assert_eq!(response.media_type, "image/png");
    }

    #[tokio::test]
    async fn send_message_emit_failure_clears_the_pending_slot() {
        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::failing();
        let err = Arc::clone(&bridge)
            .send_message(
                transport.as_ref(),
                "s1".into(),
                "hi".into(),
                None,
                DEFAULT_TIMEOUT,
            )
            .await
            .expect_err("emit fails");
        assert!(err.contains("forced failure"));
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn resolve_completes_a_pending_request() {
        let bridge = DesktopMessagesBridge::new();
        let request_id = "test-rid".to_string();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        bridge.pending.insert_for_test(request_id.clone(), tx);

        bridge.resolve(MessageBridgeResponse {
            request_id: request_id.clone(),
            result: Some(json!({"ok": true})),
            error: None,
        });

        assert_eq!(bridge.pending_count(), 0);
        let result = rx.await.unwrap();
        assert_eq!(result.unwrap(), json!({"ok": true}));
    }

    #[tokio::test]
    async fn resolve_propagates_error_field() {
        let bridge = DesktopMessagesBridge::new();
        let request_id = "rid-err".to_string();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        bridge.pending.insert_for_test(request_id.clone(), tx);

        bridge.resolve(MessageBridgeResponse {
            request_id,
            result: None,
            error: Some("dexie offline".to_string()),
        });

        let result = rx.await.unwrap();
        assert_eq!(result.unwrap_err(), "dexie offline");
    }

    #[test]
    fn resolve_for_unknown_request_id_is_noop() {
        let bridge = DesktopMessagesBridge::new();
        bridge.resolve(MessageBridgeResponse {
            request_id: "no-such-id".to_string(),
            result: Some(json!({})),
            error: None,
        });
        assert_eq!(bridge.pending_count(), 0);
    }

    #[tokio::test]
    async fn resolve_with_neither_result_nor_error_returns_a_generic_error() {
        let bridge = DesktopMessagesBridge::new();
        let request_id = "rid-malformed".to_string();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        bridge.pending.insert_for_test(request_id.clone(), tx);

        bridge.resolve(MessageBridgeResponse {
            request_id,
            result: None,
            error: None,
        });

        let result = rx.await.unwrap();
        let err = result.unwrap_err();
        assert!(err.contains("neither result nor error"));
    }

    #[tokio::test]
    async fn resolve_preserves_explicit_json_null_result() {
        let bridge = DesktopMessagesBridge::new();
        let request_id = "rid-null".to_string();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        bridge.pending.insert_for_test(request_id.clone(), tx);

        let response: MessageBridgeResponse =
            serde_json::from_str(r#"{"requestId":"rid-null","result":null}"#).unwrap();
        bridge.resolve(response);
        assert_eq!(rx.await.unwrap().unwrap(), Value::Null);
    }

    #[tokio::test]
    async fn dropping_inflight_json_and_media_requests_leaks_zero_slots() {
        use std::future::Future;

        let bridge = DesktopMessagesBridge::new();
        let transport = RecordingBridgeTransport::new();
        for _ in 0..100 {
            let fut = Arc::clone(&bridge).list_sessions(
                transport.as_ref(),
                10,
                0,
                None,
                DEFAULT_TIMEOUT,
            );
            let mut fut = Box::pin(fut);
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(fut.as_mut().poll(&mut cx).is_pending());
            drop(fut);

            let mfut = Arc::clone(&bridge).session_media(
                transport.as_ref(),
                "s1".into(),
                "h1".into(),
                "original".into(),
                DEFAULT_TIMEOUT,
            );
            let mut mfut = Box::pin(mfut);
            assert!(mfut.as_mut().poll(&mut cx).is_pending());
            drop(mfut);
        }
        assert_eq!(bridge.pending_count(), 0);
        assert_eq!(bridge.pending_media_count(), 0);
    }

    #[tokio::test]
    async fn register_grows_pending_count() {
        let bridge = DesktopMessagesBridge::new();
        let (_id1, _slot1, _rx1) = bridge.pending.register();
        let (_id2, _slot2, _rx2) = bridge.pending.register();
        assert_eq!(bridge.pending_count(), 2);
    }
}
