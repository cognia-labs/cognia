//! The data plane: how every message / session RPC arm reaches the canonical
//! store.
//!
//! The conversations belong to the brain, the process that runs the Dexie
//! schema: the desktop WebView, or the headless Node brain behind
//! `cognia-server`. A request emits a `companion://*-request` frame over a
//! [`BridgeTransport`] and waits for the brain's answer.
//!
//! [`DataPlane::pick`] resolves in this order (ADR-0059):
//!
//! 1. A **connected headless Node brain** (`ws_bridge` socket transport).
//! 2. The **desktop WebView** (a renderer is present).
//!
//! With neither there is nothing to read or write, so the caller answers
//! [`HOST_UNAVAILABLE`] (ADR-0250 §4): the host keeps no second copy that would
//! show an empty list as if the conversations were gone, or accept a write the
//! brain never sees. Clients keep showing their own mirror and retry.
//!
//! Each `DataPlane` method returns `serde_json::Value` because that's the
//! shape the RPC handler ultimately serializes.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::{
    bridge_transport::BridgeTransport, desktop_messages_bridge::DesktopMessagesBridge, SharedState,
};

/// The transcript error code of a request that found no data plane: the host's
/// brain is not connected, so nothing was read or written. Mapped to a
/// retryable 503 by `RpcError::transcript`.
pub const HOST_UNAVAILABLE: &str = "HOST_UNAVAILABLE";

/// Only a request that found no data plane may claim nothing was written:
/// `remote_execution` gives that operation back for a retry instead of
/// recording it. A brain answering a bridged write with the same code is not
/// trusted to have written nothing, so it is recorded as a store error
/// (retryable, replayed) instead.
fn bridged<T>(result: Result<T, String>) -> Result<T, String> {
    result.map_err(|error| {
        if error == HOST_UNAVAILABLE {
            "TRANSCRIPT_STORE_ERROR".to_string()
        } else {
            error
        }
    })
}

/// Host-derived audience; role labels in client JSON never establish authority.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairedReader {
    Owner,
    Member,
}

impl PairedReader {
    /// The loopback service principal (the Host's own brain and CLI) already
    /// bypasses device capability checks ([`crate::jwt::is_service_scope`]), so
    /// it reads as the Host owner. A person child's `person-brain` scope never
    /// matches it. Every other caller needs positive owner-device proof.
    pub fn for_caller(tenant: Option<&str>, device: &str, scope: Option<&str>) -> Self {
        if crate::jwt::is_service_scope(scope) {
            return Self::Owner;
        }
        Self::for_device(tenant, device)
    }

    pub fn for_device(tenant: Option<&str>, device: &str) -> Self {
        let owner = tenant
            .zip(crate::security_store::security_store())
            .map(|(tenant, store)| store.is_owner_device(tenant, device));
        Self::from_owner_result(owner)
    }

    fn from_owner_result<E>(result: Option<Result<bool, E>>) -> Self {
        if matches!(result, Some(Ok(true))) {
            Self::Owner
        } else {
            Self::Member
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Member => "member",
        }
    }

    pub fn stamp(self, mut payload: Value) -> Value {
        if let Some(map) = payload.as_object_mut() {
            map.remove("paired_reader");
            map.insert("pairedReader".into(), Value::String(self.as_str().into()));
        }
        payload
    }
}

/// Bind identity at emission, after the legacy bus serializes its request.
/// This keeps shared bus structs transport-neutral while covering every arm.
pub struct PairedReaderTransport {
    inner: Arc<dyn BridgeTransport>,
    reader: PairedReader,
    caller_device_id: Option<String>,
}

impl PairedReaderTransport {
    pub fn bind(inner: Arc<dyn BridgeTransport>, reader: PairedReader) -> Arc<dyn BridgeTransport> {
        Arc::new(Self {
            inner,
            reader,
            caller_device_id: None,
        })
    }

    pub fn bind_device(
        inner: Arc<dyn BridgeTransport>,
        reader: PairedReader,
        device_id: &str,
    ) -> Arc<dyn BridgeTransport> {
        Arc::new(Self {
            inner,
            reader,
            caller_device_id: (!device_id.is_empty()).then(|| device_id.to_string()),
        })
    }
}

impl BridgeTransport for PairedReaderTransport {
    fn emit(&self, channel: &str, payload: Value) -> Result<(), String> {
        let mut stamped = self.reader.stamp(payload);
        if let Some(map) = stamped.as_object_mut() {
            map.remove("caller_device_id");
            if let Some(device_id) = &self.caller_device_id {
                map.insert("callerDeviceId".into(), Value::String(device_id.clone()));
            }
        }
        self.inner.emit(channel, stamped)
    }
    fn reserve_request(&self) -> Result<crate::bridge_transport::BridgeRequestGuard, String> {
        self.inner.reserve_request()
    }
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }
}

/// Dispatch target for one RPC invocation: a round-trip through a bridge to
/// whichever process hosts the brain.
pub struct DataPlane {
    bridge: Arc<DesktopMessagesBridge>,
    transport: Arc<dyn BridgeTransport>,
}

impl DataPlane {
    pub fn for_paired_reader(self, reader: PairedReader) -> Self {
        Self {
            bridge: self.bridge,
            transport: PairedReaderTransport::bind(self.transport, reader),
        }
    }

    /// The brain that answers for this process, or `None` while none is
    /// connected. A person partition never falls through to the operator's
    /// renderer.
    pub fn pick(state: &SharedState) -> Option<Self> {
        if let Some(socket) = super::ws_bridge::socket_bridge_transport_for_state(state) {
            return Some(Self {
                bridge: super::ws_bridge::messages_bridge(state),
                transport: socket,
            });
        }
        if super::person_partition::current().is_some() {
            return None;
        }
        state.renderer.as_ref().map(|renderer| Self {
            bridge: Arc::clone(&state.desktop_messages_bridge),
            transport: renderer.bridge_transport(),
        })
    }

    pub async fn list_sessions(
        &self,
        limit: u32,
        offset: u32,
        before: Option<i64>,
    ) -> Result<Value, String> {
        Arc::clone(&self.bridge)
            .list_sessions(
                self.transport.as_ref(),
                limit,
                offset,
                before,
                DEFAULT_TIMEOUT,
            )
            .await
    }

    pub async fn get_messages_by_session(
        &self,
        session_id: String,
        limit: Option<u32>,
        offset: Option<u32>,
    ) -> Result<Value, String> {
        Arc::clone(&self.bridge)
            .get_messages_by_session(
                self.transport.as_ref(),
                session_id,
                limit,
                offset,
                DEFAULT_TIMEOUT,
            )
            .await
    }

    pub async fn send_message(
        &self,
        session_id: String,
        content: String,
        role: Option<String>,
    ) -> Result<Value, String> {
        bridged(
            Arc::clone(&self.bridge)
                .send_message(
                    self.transport.as_ref(),
                    session_id,
                    content,
                    role,
                    DEFAULT_TIMEOUT,
                )
                .await,
        )
    }

    pub async fn update_message(
        &self,
        session_id: String,
        message_id: String,
        updates: Value,
    ) -> Result<Value, String> {
        bridged(
            Arc::clone(&self.bridge)
                .update_message(
                    self.transport.as_ref(),
                    session_id,
                    message_id,
                    updates,
                    DEFAULT_TIMEOUT,
                )
                .await,
        )
    }

    pub async fn delete_message(
        &self,
        session_id: String,
        message_id: String,
    ) -> Result<Value, String> {
        bridged(
            Arc::clone(&self.bridge)
                .delete_message(
                    self.transport.as_ref(),
                    session_id,
                    message_id,
                    DEFAULT_TIMEOUT,
                )
                .await
                .map(|_| Value::Null),
        )
    }

    pub async fn transcript_capabilities(&self) -> Result<Value, String> {
        Arc::clone(&self.bridge)
            .transcript_capabilities(self.transport.as_ref(), DEFAULT_TIMEOUT)
            .await
    }

    pub async fn session_timeline(
        &self,
        session_id: String,
        direction: Option<String>,
        cursor: Option<String>,
        limit: Option<u32>,
    ) -> Result<Value, String> {
        Arc::clone(&self.bridge)
            .session_timeline(
                self.transport.as_ref(),
                session_id,
                direction,
                cursor,
                limit,
                DEFAULT_TIMEOUT,
            )
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn session_turn_messages(
        &self,
        session_id: String,
        turn_key: String,
        revision: u64,
        detail_revision: u64,
        cursor: Option<String>,
        limit: Option<u32>,
    ) -> Result<Value, String> {
        Arc::clone(&self.bridge)
            .session_turn_messages(
                self.transport.as_ref(),
                session_id,
                turn_key,
                revision,
                detail_revision,
                cursor,
                limit,
                DEFAULT_TIMEOUT,
            )
            .await
    }

    pub async fn session_media(
        &self,
        session_id: String,
        hash: String,
        variant: String,
    ) -> Result<super::desktop_messages_bridge::MediaBridgeResponse, String> {
        Arc::clone(&self.bridge)
            .session_media(
                self.transport.as_ref(),
                session_id,
                hash,
                variant,
                DEFAULT_TIMEOUT,
            )
            .await
    }
}

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

#[cfg(test)]
mod tests {
    use parking_lot::RwLock;
    use serde_json::json;

    use super::*;
    use crate::ws_bridge::test_support::{
        clear_socket_for_testing, install_socket_for_testing, lock_slot,
    };

    #[test]
    fn paired_reader_requires_positive_owner_proof() {
        assert_eq!(
            PairedReader::from_owner_result::<&str>(Some(Ok(true))),
            PairedReader::Owner
        );
        // Member, revoked/suspended owner and unknown devices are false in SecurityStore.
        for result in [Some(Ok(false)), Some(Err("store error")), None] {
            assert_eq!(
                PairedReader::from_owner_result(result),
                PairedReader::Member
            );
        }
        assert_eq!(
            PairedReader::for_device(None, "owner"),
            PairedReader::Member
        );
    }

    #[test]
    fn only_the_exact_service_scope_reads_as_owner_without_device_proof() {
        // No store is consulted for the loopback service principal.
        assert_eq!(
            PairedReader::for_caller(None, "brain-local", Some("service")),
            PairedReader::Owner
        );
        // A person child, a device and a missing scope still need owner proof;
        // with no tenant there is none, so they stay members.
        for scope in [Some("person-brain"), Some("device"), Some("Service"), None] {
            assert_eq!(
                PairedReader::for_caller(None, "owner", scope),
                PairedReader::Member,
                "{scope:?}"
            );
        }
    }

    #[test]
    fn active_owner_is_the_only_device_role_with_a_personal_reader() {
        use crate::security_store::{install_security_store, test_guard, SecurityStore};
        let _guard = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        for device in ["owner", "suspended", "revoked"] {
            let challenge = store.issue_challenge("tenant", 100, 60).unwrap();
            let invitation = store
                .create_owner_invitation("tenant", "local-trust-root", 100, 60)
                .unwrap();
            store
                .register_owner_device(
                    "tenant",
                    &invitation,
                    &challenge.id,
                    &challenge.nonce,
                    device,
                    device,
                    "pem",
                    &format!("thumb-{device}"),
                    101,
                )
                .unwrap();
        }
        let challenge = store.issue_challenge("tenant", 100, 60).unwrap();
        let enrollment = store
            .create_worker_enrollment("tenant", "local-trust-root", 100, 60)
            .unwrap();
        store
            .register_worker_device(
                "tenant",
                &enrollment,
                &challenge.id,
                &challenge.nonce,
                "member",
                "Member",
                "pem",
                "thumb-member",
                101,
            )
            .unwrap();
        store
            .suspend_device("tenant", "local-trust-root", "suspended", true, 110)
            .unwrap();
        store
            .revoke_device("tenant", "local-trust-root", "revoked", true, 110)
            .unwrap();
        install_security_store(Some(store));
        assert_eq!(
            PairedReader::for_device(Some("tenant"), "owner"),
            PairedReader::Owner
        );
        for device in ["member", "suspended", "revoked", "unknown"] {
            assert_eq!(
                PairedReader::for_device(Some("tenant"), device),
                PairedReader::Member
            );
        }
        assert_eq!(
            PairedReader::for_device(None, "owner"),
            PairedReader::Member
        );
        assert_eq!(
            PairedReader::for_device(Some("another"), "owner"),
            PairedReader::Member
        );
        install_security_store(None);
        assert_eq!(
            PairedReader::for_device(Some("tenant"), "owner"),
            PairedReader::Member
        );
    }

    #[test]
    fn every_paired_bridge_payload_overwrites_client_role() {
        struct Recorder(parking_lot::Mutex<Vec<(String, Value)>>);
        impl BridgeTransport for Recorder {
            fn emit(&self, channel: &str, payload: Value) -> Result<(), String> {
                self.0.lock().push((channel.into(), payload));
                Ok(())
            }
            fn kind(&self) -> &'static str {
                "recording"
            }
        }
        let recorder = Arc::new(Recorder(parking_lot::Mutex::new(Vec::new())));
        let transport = PairedReaderTransport::bind(recorder.clone(), PairedReader::Member);
        for channel in [
            "sync-pull",
            "session-list",
            "message-get-by-session",
            "session-timeline",
            "session-turn-messages",
            "message-update",
            "message-delete",
            "session-media",
        ] {
            transport
                .emit(
                    channel,
                    json!({"pairedReader": "owner", "paired_reader": "owner"}),
                )
                .unwrap();
        }
        assert_eq!(transport.kind(), "recording");
        assert!(transport.reserve_request().is_ok());
        for (_, payload) in recorder.0.lock().iter() {
            assert_eq!(payload["pairedReader"], "member");
            assert!(payload.get("paired_reader").is_none());
        }
    }

    #[tokio::test]
    async fn paired_data_plane_arms_emit_the_bound_role() {
        struct Responder {
            bridge: Arc<DesktopMessagesBridge>,
            frames: parking_lot::Mutex<Vec<Value>>,
        }
        impl BridgeTransport for Responder {
            fn emit(&self, _channel: &str, payload: Value) -> Result<(), String> {
                self.frames.lock().push(payload.clone());
                self.bridge
                    .resolve(crate::desktop_messages_bridge::MessageBridgeResponse {
                        request_id: payload["requestId"].as_str().unwrap().into(),
                        result: Some(json!({})),
                        error: None,
                    });
                Ok(())
            }
            fn kind(&self) -> &'static str {
                "responding"
            }
        }
        for reader in [PairedReader::Owner, PairedReader::Member] {
            let bridge = DesktopMessagesBridge::new();
            let responder = Arc::new(Responder {
                bridge: bridge.clone(),
                frames: parking_lot::Mutex::new(Vec::new()),
            });
            let plane = DataPlane {
                bridge,
                transport: responder.clone(),
            }
            .for_paired_reader(reader);
            plane.list_sessions(10, 0, None).await.unwrap();
            plane
                .get_messages_by_session("s".into(), None, None)
                .await
                .unwrap();
            plane
                .session_timeline("s".into(), None, None, None)
                .await
                .unwrap();
            plane
                .session_turn_messages("s".into(), "turn:m".into(), 1, 1, None, None)
                .await
                .unwrap();
            plane
                .update_message("s".into(), "m".into(), json!({"pairedReader":"owner"}))
                .await
                .unwrap();
            plane.delete_message("s".into(), "m".into()).await.unwrap();
            let frames = responder.frames.lock();
            assert_eq!(frames.len(), 6);
            for frame in frames.iter() {
                assert_eq!(frame["pairedReader"], reader.as_str());
            }
        }
    }

    fn test_state() -> SharedState {
        use crate::{
            deny_list::DenyList, event_bus::EventBus, idempotency::IdempotencyCache, CompanionState,
        };
        Arc::new(CompanionState {
            secret: RwLock::new(vec![0u8; 32]),
            deny_list: Arc::new(DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: crate::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
            push_tokens: crate::push::PushTokenRegistry::new(),
        })
    }

    // ── pick ordering (ADR-0059 / R4) ─────────────────────────────────────

    #[tokio::test]
    async fn pick_uses_the_connected_brain() {
        let _guard = lock_slot().await;
        let state = test_state();
        let _rx = install_socket_for_testing(&state);

        let plane = DataPlane::pick(&state).expect("a connected brain is a data plane");
        assert_eq!(plane.transport.kind(), "socket");

        clear_socket_for_testing();
    }

    /// With no brain and no renderer there is no second store to answer from:
    /// the caller refuses with `HOST_UNAVAILABLE` for reads and writes alike.
    #[tokio::test]
    async fn pick_returns_none_with_no_brain_and_no_webview() {
        let _guard = lock_slot().await;
        let state = test_state();
        clear_socket_for_testing();
        assert!(DataPlane::pick(&state).is_none());
    }

    /// Only a request that never reached a brain may say nothing was written;
    /// the same code from a bridged brain becomes a store error, which is
    /// recorded and replayed.
    #[test]
    fn a_bridged_host_unavailable_is_not_trusted_as_unwritten() {
        assert_eq!(
            bridged::<Value>(Err(HOST_UNAVAILABLE.to_string())),
            Err("TRANSCRIPT_STORE_ERROR".to_string())
        );
        assert_eq!(
            bridged::<Value>(Err("SESSION_NOT_FOUND".to_string())),
            Err("SESSION_NOT_FOUND".to_string())
        );
        assert_eq!(bridged(Ok(Value::Null)), Ok(Value::Null));
    }
}
