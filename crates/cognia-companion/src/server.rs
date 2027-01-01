//! Axum HTTP server for the unversioned Companion API.
//!
//! # Port separation rationale
//!
//! The companion API runs on its own TCP port (default 27890) rather than
//! sharing the MCP server port (default from `mcp_server/http_server.rs`).
//! This keeps the MCP server untouched and gives M2.4 (JWT verifier middleware),
//! M2.5 (RPC routes), and M2.6 (WS upgrade) clean, independent mount points on
//! a single axum `Router`.  Sharing a port via `Router::merge` would require
//! significant changes to the existing MCP server's state model.
//!
//! # Bind strategy
//!
//! When `bind_loopback_only` is `true`, the server binds to `127.0.0.1`
//! (only processes on the same machine can reach it).  When `false`, it binds
//! to `0.0.0.0` (LAN-accessible).  M2.8 exposes a UI toggle; M2.3 defaults to
//! loopback-only until LAN access is explicitly enabled.
//!
//! # TLS (M2.9)
//!
//! The server always terminates HTTPS using the self-signed cert from
//! [`super::tls::ensure_certificate`]. Mobile clients pin the SPKI fingerprint
//! out-of-band via the QR pair payload, so chain validation is intentionally
//! bypassed on the client side. Cloudflared tunnel connects to the local
//! HTTPS origin with `--no-tls-verify` (see [`super::tunnel::launch`]).
//!
//! # Graceful shutdown
//!
//! Uses `axum_server::Handle::graceful_shutdown` driven off the same
//! `tokio::sync::watch` channel the previous plain-HTTP path used. Callers
//! send `()` to drain and exit.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use super::{
    a2a, acp, healthz, tls::TlsMaterial, ws, ws_bridge, ws_browser_companion, ws_terminal,
    ws_worker,
};
use axum::{
    extract::Request,
    http::{header, HeaderValue, Method, StatusCode},
    middleware::Next,
    middleware::{from_fn, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{any, delete, get, post, put},
    Extension, Router,
};
use axum_server::tls_rustls::RustlsConfig;
use tokio::sync::watch;
use tower_http::limit::RequestBodyLimitLayer;

use super::{lark_entry, middleware, SharedState};

/// 64 KiB — pair request bodies are tiny; the generous limit leaves room for
/// future endpoints (e.g., push-token registration in M4.6).
const BODY_LIMIT_BYTES: usize = 64 * 1024;
const INTERNAL_BODY_LIMIT_BYTES: usize = 16 * 1024 * 1024;
const WORKFLOW_APP_UPLOAD_BODY_LIMIT_BYTES: usize = 11 * 1024 * 1024;
/// `browser_context_submit` carries captured page text, up to
/// `BROWSER_CONTEXT_LIMITS.requestBytes` in `packages/companion-client`
/// (ADR-0228 §2). The contract's own validator is the boundary; this only has
/// to let a request the contract admits reach it. Kept equal to that constant —
/// a smaller transport cap answered `payload_too_large` for every whole-page
/// capture over 64 KiB that the contract had promised to accept.
const BROWSER_CONTEXT_SUBMIT_BODY_LIMIT_BYTES: usize = 640 * 1024;

/// One upload chunk from a paired client: 256 KiB of file
/// (`REMOTE_UPLOAD_CHUNK_BYTES` in `lib/chat/attachments/prepare.ts`) is about
/// 342 KiB as base64, plus its envelope.
const REMOTE_UPLOAD_CHUNK_BODY_LIMIT_BYTES: usize = 384 * 1024;

async fn limit_public_request_body(request: Request, next: Next) -> Response {
    use tower::{Layer as _, ServiceExt as _};
    // The bulk upload RPCs carry up to 64 KiB of raw bytes as base64
    // (~86 KiB JSON): a run's resource, and a working copy handed to an
    // always-on host (ADR-0224). Keep other public requests at their
    // existing 64 KiB cap; the transfer handler still validates the decoded
    // chunk size and hash.
    let limit = match (request.method() == Method::POST, request.uri().path()) {
        // A turn includes system prompts, tool schemas and inline content, and
        // a twin source a photo or file as base64. Give them the same bounded
        // budget as internal RPC; authentication and command validation still
        // apply normally.
        (
            true,
            "/api/_rpc/agent_send"
            | "/api/_rpc/external_agent_run_turn"
            | "/api/_rpc/twin_source_create",
        ) => INTERNAL_BODY_LIMIT_BYTES,
        (
            true,
            "/api/_rpc/task_resource_upload_write_chunk"
            | "/api/_rpc/code_snapshot_upload_write_chunk",
        ) => 128 * 1024,
        (true, "/api/_rpc/browser_context_submit") => BROWSER_CONTEXT_SUBMIT_BODY_LIMIT_BYTES,
        (
            true,
            "/api/_rpc/session_attachment_upload_chunk" | "/api/_rpc/files_library_upload_chunk",
        ) => REMOTE_UPLOAD_CHUNK_BODY_LIMIT_BYTES,
        // An image for a new Lark app. The handler checks its bearer before it
        // reads any of the body.
        (true, "/connectors/internal/lark/app-avatar") => {
            cognia_connectors::state::STAGED_AVATAR_REQUEST_BYTES
        }
        _ => BODY_LIMIT_BYTES,
    };
    let service = tower::service_fn(
        move |request: Request<tower_http::body::Limited<axum::body::Body>>| {
            let next = next.clone();
            async move {
                Ok::<_, std::convert::Infallible>(
                    next.run(request.map(axum::body::Body::new)).await,
                )
            }
        },
    );
    // Json's default 2 MiB extractor limit must match the transport budget,
    // or an admitted agent turn would still fail inside the handler.
    match RequestBodyLimitLayer::new(limit)
        .layer(axum::extract::DefaultBodyLimit::max(limit).layer(service))
        .oneshot(request)
        .await
    {
        Ok(response) => response.map(axum::body::Body::new),
        Err(never) => match never {},
    }
}

/// Outermost HTTP RPC ingress observer: sits outside CORS, route boundary,
/// drain rejection, body-limit, auth, and bare-error conversion so every HTTP RPC
/// duration captures pre-handler admission and response construction. Skips CORS
/// `OPTIONS` preflights and internal `host_turn_observe` self-reporting.
async fn observe_http_rpc_ingress(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if request.method() == axum::http::Method::OPTIONS {
        return next.run(request).await;
    }
    let path = request.uri().path();
    let plane = if path.starts_with("/api/_rpc/") {
        Some(super::metrics::RpcPlane::Public)
    } else if path.starts_with("/internal/_rpc/") && path != "/internal/_rpc/host_turn_observe" {
        Some(super::metrics::RpcPlane::Internal)
    } else {
        None
    };
    let Some(plane) = plane else {
        return next.run(request).await;
    };
    let started = std::time::Instant::now();
    let response = next.run(request).await;
    super::metrics::record_http_rpc_ingress(plane, response.status(), started.elapsed());
    response
}

async fn harden_internal_response(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if let Ok(contract) = super::command_manifest::headless_contract() {
        if let Ok(value) = HeaderValue::from_str(contract.catalog_hash()) {
            response
                .headers_mut()
                .insert("x-cognia-headless-catalog-hash", value);
        }
        if let Ok(value) = HeaderValue::from_str(&contract.schema_version().to_string()) {
            response
                .headers_mut()
                .insert("x-cognia-headless-contract-version", value);
        }
    }
    response
}

// Defined with the other transport leaves (ADR-0196); `server::DEFAULT_PORT`
// is the path the app, `fleet` and the headless binary name it by.
pub use cognia_companion_connectivity::DEFAULT_PORT;
const MAX_DRAIN_DURATION: Duration = Duration::from_secs(300);
const SECURITY_STORE_MAINTENANCE_INTERVAL: Duration = Duration::from_secs(60);

/// Whether this process takes new writes, and how many it is handling.
struct WriteBarrier {
    draining: AtomicBool,
    paused: AtomicBool,
    active: AtomicUsize,
}

impl WriteBarrier {
    const fn new() -> Self {
        Self {
            draining: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            active: AtomicUsize::new(0),
        }
    }

    fn accepts_writes(&self) -> bool {
        !self.draining.load(Ordering::SeqCst) && !self.paused.load(Ordering::SeqCst)
    }
}

#[cfg(not(test))]
fn write_barrier() -> &'static WriteBarrier {
    static BARRIER: WriteBarrier = WriteBarrier::new();
    &BARRIER
}

/// One barrier per test thread. With a shared one, a test that drains or
/// pauses the server gets a 503 answered to every write another test sends
/// at that moment.
#[cfg(test)]
fn write_barrier() -> &'static WriteBarrier {
    thread_local! {
        static BARRIER: &'static WriteBarrier = Box::leak(Box::new(WriteBarrier::new()));
    }
    BARRIER.with(|barrier| *barrier)
}

pub fn is_draining() -> bool {
    write_barrier().draining.load(Ordering::SeqCst)
}

pub fn begin_draining() {
    write_barrier().draining.store(true, Ordering::SeqCst);
}

/// Mutating requests the companion API is handling right now.
pub fn active_mutations() -> usize {
    write_barrier().active.load(Ordering::SeqCst)
}

pub fn is_accepting_writes() -> bool {
    write_barrier().accepts_writes()
}

pub struct WritePauseGuard(&'static WriteBarrier);

impl Drop for WritePauseGuard {
    fn drop(&mut self) {
        self.0.paused.store(false, Ordering::SeqCst);
    }
}

pub struct ActiveMutationGuard(&'static WriteBarrier);

impl Drop for ActiveMutationGuard {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Acquire a mutation slot against the shared write-pause/drain barrier.
///
/// Used by both the HTTP middleware and the transport-agnostic RPC entry point
/// (`remote_execution`) so connected WebRTC/relay/A2A/ACP writes honor the
/// exact same backup/upgrade quiesce fence as HTTP requests.
pub fn try_acquire_mutation_guard() -> Result<ActiveMutationGuard, cognia_problem::Problem> {
    let barrier = write_barrier();
    if !barrier.accepts_writes() {
        return Err(draining_problem());
    }
    barrier.active.fetch_add(1, Ordering::SeqCst);
    let guard = ActiveMutationGuard(barrier);
    if !barrier.accepts_writes() {
        return Err(draining_problem());
    }
    Ok(guard)
}

/// Count a write that an already admitted HTTP request hands to a task of its
/// own. The request passed the barrier, so a pause that begins meanwhile waits
/// for this work instead of refusing it half way.
pub fn hold_mutation_guard() -> ActiveMutationGuard {
    let barrier = write_barrier();
    barrier.active.fetch_add(1, Ordering::SeqCst);
    ActiveMutationGuard(barrier)
}

pub async fn pause_writes() -> Result<WritePauseGuard, String> {
    let barrier = write_barrier();
    barrier
        .paused
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .map_err(|_| "server writes are already paused".to_string())?;
    let guard = WritePauseGuard(barrier);
    let deadline = tokio::time::Instant::now() + MAX_DRAIN_DURATION;
    while barrier.active.load(Ordering::SeqCst) != 0 {
        if tokio::time::Instant::now() >= deadline {
            return Err("timed out waiting for active mutations to drain".into());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    Ok(guard)
}

#[cfg(any(test, feature = "test-support"))]
pub fn set_draining_for_test(value: bool) {
    write_barrier().draining.store(value, Ordering::SeqCst);
}

// ---------------------------------------------------------------------------
// Public handle
// ---------------------------------------------------------------------------

/// Returned by [`spawn_server`] so the caller can record the bound port and
/// send the graceful-shutdown signal later.
#[derive(Clone)]
pub struct ServerHandle {
    /// The port the listener is actually bound to (`0` → OS-assigned).
    pub bound_port: u16,
    /// Send `()` here to initiate graceful shutdown.
    ///
    /// Read by tests and by `CompanionServerState::stop`.
    #[allow(dead_code)]
    pub shutdown: watch::Sender<()>,
    pub terminated: watch::Receiver<bool>,
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum CompanionServerError {
    #[error("companion server bind failed on {addr}: {source}")]
    Bind {
        addr: SocketAddr,
        #[source]
        source: std::io::Error,
    },
    #[error("companion TLS config load failed: {0}")]
    Tls(String),
    #[error("companion security database initialization failed: {0}")]
    Security(String),
}

impl serde::Serialize for CompanionServerError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Spawn the companion axum server with TLS and return a [`ServerHandle`].
///
/// # Arguments
///
/// - `port` — TCP port.  Pass `0` to let the OS choose an ephemeral port
///   (useful in tests).
/// - `bind_loopback_only` — `true` → `127.0.0.1`; `false` → `0.0.0.0`.
/// - `tls` — TLS material loaded by [`super::tls::ensure_certificate`].
/// - `state` — shared companion state (secret, redemption LRU, app handle).
pub async fn spawn_server(
    port: u16,
    bind_loopback_only: bool,
    tls: TlsMaterial,
    state: SharedState,
) -> Result<ServerHandle, CompanionServerError> {
    write_barrier().draining.store(false, Ordering::SeqCst);
    // rustls 0.23 needs an explicit crypto provider before building any TLS
    // config; install one idempotently in case the server is spawned from a
    // context that never ran `main.rs` (tests, headless entry points).
    super::ensure_crypto_provider();

    let ip: IpAddr = if bind_loopback_only {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    };
    let addr = SocketAddr::new(ip, port);

    // Bind synchronously so we can return the ephemeral port before serving.
    let std_listener = std::net::TcpListener::bind(addr)
        .map_err(|source| CompanionServerError::Bind { addr, source })?;
    std_listener
        .set_nonblocking(true)
        .map_err(|source| CompanionServerError::Bind { addr, source })?;
    let bound_port = std_listener
        .local_addr()
        .map_err(|source| CompanionServerError::Bind { addr, source })?
        .port();

    let rustls_config = RustlsConfig::from_pem_file(&tls.cert_pem_path, &tls.key_pem_path)
        .await
        .map_err(|e| CompanionServerError::Tls(e.to_string()))?;

    let app = tag_listener(build_router(state), TransportPlane::Tls);

    let server_handle = axum_server::Handle::new();
    let (tx, mut rx) = watch::channel(());
    let (terminated_tx, terminated_rx) = watch::channel(false);

    // Bridge the watch channel to axum-server's graceful_shutdown.
    let shutdown_target = server_handle.clone();
    tokio::spawn(async move {
        if rx.changed().await.is_ok() {
            begin_draining();
            shutdown_target.graceful_shutdown(Some(MAX_DRAIN_DURATION));
        }
    });

    let serve_handle = server_handle.clone();
    tokio::spawn(async move {
        // `into_make_service_with_connect_info::<SocketAddr>()` so the
        // `pre_auth_rate_limit` middleware can extract the peer IP for its
        // per-source-IP token bucket (see `middleware::pre_auth_rate_limit`).
        // axum-server 0.8 made `from_tcp_rustls` fallible (it now builds the
        // rustls acceptor eagerly), so unwrap the `Result` before chaining.
        let server = match axum_server::from_tcp_rustls(std_listener, rustls_config) {
            Ok(server) => server,
            Err(e) => {
                log::warn!("companion-api server failed to build TLS acceptor: {e}");
                return;
            }
        };
        // Both desktop and headless Hosts enter here. Keep maintenance tied to
        // this listener's lifetime, including graceful shutdown and failures.
        tokio::select! {
            result = server
                .handle(serve_handle)
                .serve(app.into_make_service_with_connect_info::<SocketAddr>()) => {
                if let Err(e) = result {
                    log::warn!("companion-api server exited with error: {e}");
                }
            }
            () = maintain_security_store() => {}
        }
        let _ = terminated_tx.send(true);
    });

    Ok(ServerHandle {
        bound_port,
        shutdown: tx,
        terminated: terminated_rx,
    })
}

/// The first tick sweeps immediately; subsequent ticks cover long-lived Hosts.
async fn maintain_security_store() {
    let mut interval = tokio::time::interval(SECURITY_STORE_MAINTENANCE_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        let Some(store) = super::security_store::security_store() else {
            continue;
        };
        // SQLite and its connection mutex must not block the server executor.
        let retained = store.clone();
        match tokio::task::spawn_blocking(move || {
            retained.purge_completed_idempotency_records(super::security_store::unix_time_secs())
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => log::warn!("companion idempotency retention failed: {error}"),
            Err(error) => log::warn!("companion idempotency retention worker failed: {error}"),
        }
        // Lapsed terminal shares (ADR-0274). Live sockets recheck on their own.
        let shares = store.clone();
        match tokio::task::spawn_blocking(move || {
            shares.expire_terminal_session_grants(super::security_store::unix_time_secs())
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => log::warn!("terminal share expiry sweep failed: {error}"),
            Err(error) => log::warn!("terminal share expiry sweep worker failed: {error}"),
        }
        // Lapsed workspace grants (ADR-0245 §6): revoked, and the streams of
        // each device that lost one closed, on whichever Host runs this.
        match tokio::task::spawn_blocking(move || {
            super::device_lifecycle::sweep_expired_workspace_grants(
                &store,
                super::security_store::unix_time_secs(),
            )
        })
        .await
        {
            Ok(Ok(0)) => {}
            Ok(Ok(ended)) => log::info!("{ended} workspace grant(s) lapsed and were revoked"),
            Ok(Err(error)) => log::warn!("workspace grant expiry sweep failed: {error}"),
            Err(error) => log::warn!("workspace grant expiry sweep worker failed: {error}"),
        }
    }
}

/// Spawn the **plaintext, loopback-only** browser listener.
///
/// A browser cannot pin the self-signed certificate the HTTPS listener
/// presents, so `https://127.0.0.1:27890` is unreachable from a tab without a
/// manual certificate interstitial. `http://127.0.0.1` needs no certificate at
/// all — it is "potentially trustworthy" per Secure Contexts, so it is exempt
/// from mixed-content blocking — which makes it the one address a browser can
/// reach this Host on unaided. See `browser_access` for why this is opt-in.
///
/// Hard-bound to `127.0.0.1`, never `0.0.0.0`: the whole justification for
/// dropping TLS is that the bytes cannot leave the machine. The `bind_loopback_only`
/// switch that governs the HTTPS listener deliberately has no counterpart here.
///
/// Requests carry the same authority as on the HTTPS plane — a DPoP-bound
/// device access token — and the same `WebOriginPolicy` gates the Origin.
pub async fn spawn_browser_listener(
    port: u16,
    state: SharedState,
    origin_policy: super::web_origin::WebOriginPolicy,
) -> Result<ServerHandle, CompanionServerError> {
    let app = tag_listener(
        build_router_with_origin_policy(state, origin_policy),
        TransportPlane::Plaintext,
    );
    let handle = spawn_loopback_plaintext(port, app, "browser listener").await?;
    log::info!(
        "companion browser listener bound on http://127.0.0.1:{}",
        handle.bound_port
    );
    Ok(handle)
}

/// Spawn the **tunnel ingress** listener a dev-tunnel forward targets
/// (ADR-0235 §4, [`super::tunnel_ingress`]).
///
/// Plaintext and hard-bound to `127.0.0.1` like the browser listener: the
/// forward runs on this machine and the tunnel terminates TLS at its public
/// edge. It serves the HTTPS listener's router and origin policy, because
/// its callers are the same remote clients. Unlike both other listeners, it
/// tags every request as tunnel ingress, so no loopback privilege and no
/// `LoopbackPlaintext` execution is reachable through it, whatever the
/// forward's peer address or the headers it relays.
pub async fn spawn_tunnel_ingress_listener(
    port: u16,
    state: SharedState,
) -> Result<ServerHandle, CompanionServerError> {
    let app = tag_listener(build_router(state), TransportPlane::TunnelIngress);
    let handle = spawn_loopback_plaintext(port, app, "tunnel ingress listener").await?;
    log::info!(
        "companion tunnel ingress listener bound on http://127.0.0.1:{}",
        handle.bound_port
    );
    Ok(handle)
}

/// Tag every request on a listener with the plane it serves and the listener
/// kind the loopback gates read. The outermost layer, so a request reaches no
/// route untagged; a client cannot set a request extension.
fn tag_listener(router: Router, plane: TransportPlane) -> Router {
    router
        .layer(Extension(plane.listener_kind()))
        .layer(Extension(plane))
}

/// Bind `127.0.0.1:<port>` and serve `app` over plaintext until shutdown.
///
/// Shared by the browser and tunnel ingress listeners. Neither may ever bind
/// another interface: the browser plane drops TLS because its bytes cannot
/// leave the machine, and the ingress plane exists only for a local forward.
async fn spawn_loopback_plaintext(
    port: u16,
    app: Router,
    label: &'static str,
) -> Result<ServerHandle, CompanionServerError> {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let std_listener = std::net::TcpListener::bind(addr)
        .map_err(|source| CompanionServerError::Bind { addr, source })?;
    std_listener
        .set_nonblocking(true)
        .map_err(|source| CompanionServerError::Bind { addr, source })?;
    let bound_port = std_listener
        .local_addr()
        .map_err(|source| CompanionServerError::Bind { addr, source })?
        .port();

    let server_handle = axum_server::Handle::new();
    let (tx, mut rx) = watch::channel(());
    let (terminated_tx, terminated_rx) = watch::channel(false);

    let shutdown_target = server_handle.clone();
    tokio::spawn(async move {
        if rx.changed().await.is_ok() {
            shutdown_target.graceful_shutdown(Some(MAX_DRAIN_DURATION));
        }
    });

    let serve_handle = server_handle.clone();
    tokio::spawn(async move {
        // axum-server 0.8 made `from_tcp` fallible; unwrap the `Result` before
        // chaining, exactly as the TLS listener above does.
        let server = match axum_server::from_tcp(std_listener) {
            Ok(server) => server,
            Err(e) => {
                log::warn!("companion {label} failed to build acceptor: {e}");
                let _ = terminated_tx.send(true);
                return;
            }
        };
        let result = server
            .handle(serve_handle)
            .serve(app.into_make_service_with_connect_info::<SocketAddr>())
            .await;
        if let Err(e) = result {
            log::warn!("companion {label} exited with error: {e}");
        }
        let _ = terminated_tx.send(true);
    });

    Ok(ServerHandle {
        bound_port,
        shutdown: tx,
        terminated: terminated_rx,
    })
}

/// Build the axum `Router` for the companion API.
///
/// Extracted so tests can call it without binding a TCP port via
/// `Router::oneshot`.
///
/// # Route structure
///
/// ```text
/// auth routes — pre_auth_rate_limit (per-source-IP token bucket)
///   POST /api/auth/device/challenge
///   POST /api/auth/device/register
///   POST /api/auth/token
///   POST /api/auth/socket-ticket
///
/// public routes — no authentication
///   GET  /healthz
///
/// device routes — device access token plus DPoP proof
///   GET  /api/whoami
///   GET  /api/catalog
///   POST /api/_rpc/{name}
///   GET  /ws/events
/// ```
/// Which listener a request arrived on.
///
/// A handler that has to name a **same-origin** URL cannot work this out from
/// headers. A direct request carries no `x-forwarded-proto`, so every scheme
/// decision defaults to the TLS one — and the browser plane
/// (`browser_access`) is plaintext by construction, so that default handed a
/// tab `wss://127.0.0.1:27891/signaling` for a port that speaks no TLS and
/// could never complete a handshake.
///
/// The listener knows. Each one states its plane here, and nothing a client
/// sends can contradict it — unlike `x-forwarded-proto`, which is a claim by
/// whatever sits in front and is only trusted because a proxy is the authority
/// on the scheme its own clients used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportPlane {
    /// The HTTPS companion listener.
    Tls,
    /// The plaintext, loopback-only browser listener.
    Plaintext,
    /// The plaintext, loopback-bound listener a dev-tunnel forward targets
    /// (ADR-0235 §4). Loopback by address only: its requests come from the
    /// public internet, so it never maps to a loopback privilege.
    TunnelIngress,
}

impl TransportPlane {
    /// The listener kind `request_origin` classifies this plane's requests by.
    pub fn listener_kind(self) -> cognia_companion_security::request_origin::ListenerKind {
        use cognia_companion_security::request_origin::ListenerKind;
        match self {
            Self::Tls | Self::Plaintext => ListenerKind::Local,
            Self::TunnelIngress => ListenerKind::TunnelIngress,
        }
    }
}

pub fn build_router(state: SharedState) -> Router {
    build_router_with_origin_policy(state, super::web_origin::WebOriginPolicy::from_env())
}

/// Same router, with an explicitly supplied browser-origin policy.
///
/// The desktop app cannot use [`build_router`]'s env-only policy: a
/// GUI-launched process inherits no shell environment, so its allowlist lives
/// in the saved browser-access config instead
/// (`browser_access::BrowserAccessConfig`). Headless deployments keep the env
/// path.
pub fn build_router_with_origin_policy(
    state: SharedState,
    policy: super::web_origin::WebOriginPolicy,
) -> Router {
    build_router_for_mode(state, super::deployment::deployment_mode(), policy)
}

fn build_router_for_mode(
    state: SharedState,
    mode: super::deployment::DeploymentMode,
    origin_policy: super::web_origin::WebOriginPolicy,
) -> Router {
    // Before the first request: a proxied request names its client only once
    // the proxy's hostname has resolved.
    cognia_companion_security::request_origin::init_trusted_proxies();
    // Unmetered public routes — no rate limit, no JWT. Used for service
    // discovery only; do not add anything sensitive here.
    let unmetered_public_routes = Router::new()
        // Public health/discovery probe. Read-only, no authentication.
        // Surfaces version, TLS fingerprint, advertised port, and a
        // stable installation identifier so mobile clients can detect
        // cert rotation and confirm they're talking to the right
        // desktop. See `healthz` module docs.
        .route("/healthz", get(healthz::healthz_handler))
        .route("/livez", get(healthz::livez_handler))
        .route("/readyz", get(healthz::readyz_handler))
        // A2A Agent Card (a2a-protocol.org) — public discovery document. Read
        // only, discovery-safe fields only; the A2A endpoint itself (`/a2a`)
        // requires a DPoP-bound device access token below.
        .route(
            "/.well-known/agent-card.json",
            get(a2a::a2a_agent_card_handler),
        );

    let operator_routes = Router::new()
        .route("/metrics", get(super::metrics::metrics_handler))
        .route(
            "/operator/maintenance/backups",
            post(super::maintenance::backup_handler),
        )
        .route(
            "/operator/maintenance/rotate-key",
            post(super::maintenance::rotate_key_handler),
        )
        .layer(from_fn(super::host_routes::operator_admission))
        .layer(from_fn(middleware::require_loopback_operator));

    // Public Workflow App / Chatflow surface. Browser sessions are separately
    // signed and application-scoped; these routes never accept a Companion
    // device or service principal as an application identity.
    let workflow_app_routes = Router::new()
        .route(
            "/api/portal/bootstrap",
            get(super::workflow_app_api::domain_bootstrap_handler),
        )
        .route(
            "/api/apps/{app_slug}/bootstrap",
            get(super::workflow_app_api::bootstrap_handler),
        )
        .route(
            "/api/apps/{app_slug}/embed-token",
            get(super::workflow_app_api::embed_token_handler),
        )
        .route(
            "/api/apps/{app_slug}/runs",
            post(super::workflow_app_api::create_run_handler),
        )
        .route(
            "/api/apps/{app_slug}/runs/{run_id}",
            get(super::workflow_app_api::get_run_handler),
        )
        .route(
            "/api/apps/{app_slug}/runs/{run_id}/events",
            get(super::workflow_app_api::events_handler),
        )
        .route(
            "/api/apps/{app_slug}/runs/{run_id}/cancel",
            post(super::workflow_app_api::cancel_run_handler),
        )
        .route(
            "/api/apps/{app_slug}/chat-messages",
            post(super::workflow_app_api::chat_message_handler),
        )
        .route(
            "/api/apps/{app_slug}/feedback",
            post(super::workflow_app_api::feedback_handler),
        )
        .route(
            "/api/apps/{app_slug}/runs/{run_id}/shares",
            post(super::workflow_app_api::create_result_share_handler),
        )
        .route(
            "/api/apps/{app_slug}/result-shares/{code}",
            delete(super::workflow_app_api::revoke_result_share_handler),
        )
        .route(
            "/api/apps/{app_slug}/mcp",
            post(super::workflow_app_api::mcp_handler),
        )
        .route(
            "/api/apps/{app_slug}/batch-template",
            get(super::workflow_app_api::batch_template_handler),
        )
        .route(
            "/api/apps/{app_slug}/batches/{job_id}",
            get(super::workflow_app_api::batch_get_handler),
        )
        .route(
            "/api/apps/{app_slug}/batches/{job_id}/pause",
            post(super::workflow_app_api::batch_pause_handler),
        )
        .route(
            "/api/apps/{app_slug}/batches/{job_id}/resume",
            post(super::workflow_app_api::batch_resume_handler),
        )
        .route(
            "/api/apps/{app_slug}/batches/{job_id}/cancel",
            post(super::workflow_app_api::batch_cancel_handler),
        )
        .route(
            "/api/apps/{app_slug}/batches/{job_id}/export",
            get(super::workflow_app_api::batch_export_handler),
        )
        .route(
            "/api/apps/{app_slug}/human-input",
            get(super::workflow_app_api::human_input_list_handler),
        )
        .route(
            "/api/apps/{app_slug}/human-input/{request_id}/submit",
            post(super::workflow_app_api::human_input_submit_handler),
        )
        .layer(from_fn(middleware::workflow_app_rate_limit));

    // Dify 1.16 core Service API profile. The Bearer token is a hashed,
    // scoped Workflow App key resolved by the TypeScript control plane; the
    // Dify `user` field remains only an app-local subject key.
    let dify_compat_routes = Router::new()
        .route(
            "/v1/workflows/run",
            post(super::workflow_app_api::dify_workflow_run_handler),
        )
        .route(
            "/v1/workflows/run/{run_id}",
            get(super::workflow_app_api::dify_workflow_status_handler),
        )
        .route(
            "/v1/workflows/tasks/{task_id}/stop",
            post(super::workflow_app_api::dify_task_stop_handler),
        )
        .route(
            "/v1/chat-messages",
            post(super::workflow_app_api::dify_chat_message_handler),
        )
        .route(
            "/v1/chat-messages/{task_id}/stop",
            post(super::workflow_app_api::dify_task_stop_handler),
        )
        .route(
            "/v1/conversations",
            get(super::workflow_app_api::dify_conversations_handler),
        )
        .route(
            "/v1/messages",
            get(super::workflow_app_api::dify_messages_handler),
        )
        .route(
            "/v1/conversations/{conversation_id}/name",
            post(super::workflow_app_api::dify_conversation_rename_handler),
        )
        .route(
            "/v1/conversations/{conversation_id}",
            delete(super::workflow_app_api::dify_conversation_delete_handler),
        )
        .route(
            "/v1/conversations/{conversation_id}/variables",
            post(super::workflow_app_api::dify_conversation_variables_handler),
        )
        .route(
            "/v1/messages/{message_id}/feedbacks",
            post(super::workflow_app_api::dify_message_feedback_handler),
        )
        .layer(from_fn(middleware::workflow_app_rate_limit));
    let dify_upload_routes = Router::new()
        .route(
            "/v1/files/upload",
            post(super::workflow_app_api::dify_file_upload_handler),
        )
        .layer(from_fn(middleware::workflow_app_rate_limit));
    let workflow_app_large_routes = Router::new()
        .route(
            "/api/apps/{app_slug}/batches",
            post(super::workflow_app_api::batch_create_handler),
        )
        .route(
            "/api/apps/{app_slug}/human-input/{request_id}/files",
            post(super::workflow_app_api::human_input_file_upload_handler),
        )
        .layer(from_fn(middleware::workflow_app_rate_limit));

    // Canonical device routes — short-lived key-bound token + DPoP.
    //
    // The WS upgrade route uses `any()` rather than `get()` so it handles both
    // HTTP/1.1 GET upgrades and HTTP/2 CONNECT upgrades transparently.
    // It is intentionally outside the `RequestBodyLimitLayer` applied below
    // because that layer can interfere with the WS upgrade handshake.
    let device_routes = Router::new()
        .route("/api/whoami", get(super::api::whoami_handler))
        .route("/api/catalog", get(super::catalog::device_catalog_handler))
        .route(
            "/api/environment/ports/{project}/{container}/{port}",
            any(super::environment_ports::root_handler),
        )
        .route(
            "/api/environment/ports/{project}/{container}/{port}/",
            any(super::environment_ports::root_handler),
        )
        .route(
            "/api/environment/ports/{project}/{container}/{port}/{*tail}",
            any(super::environment_ports::handler),
        )
        // ADR-0231: preview grants shared with one paired device.
        .route(
            "/api/sandbox/previews",
            get(super::sandbox_previews::device_list),
        )
        .route(
            "/api/sandbox/previews/{grant}",
            any(super::sandbox_previews::device_root_handler),
        )
        .route(
            "/api/sandbox/previews/{grant}/",
            any(super::sandbox_previews::device_root_handler),
        )
        .route(
            "/api/sandbox/previews/{grant}/{*tail}",
            any(super::sandbox_previews::device_handler),
        )
        .route("/api/_rpc/{name}", post(super::api::rpc_handler))
        .route(
            "/api/sessions/{session_id}/media/{hash}",
            get(super::session_media::session_media_handler),
        )
        .route(
            "/api/operations/{operation_id}",
            get(super::api::operation_handler),
        )
        .route(
            "/api/workflow-deployments/{deployment_id}/runs",
            post(super::workflow_api::create_run_handler),
        )
        .route(
            "/api/workflow-runs/{run_id}",
            get(super::workflow_api::get_run_handler),
        )
        .route(
            "/api/workflow-runs/{run_id}/events",
            get(super::workflow_api::events_handler),
        )
        .route(
            "/api/workflow-runs/{run_id}/cancel",
            post(super::workflow_api::cancel_run_handler),
        )
        // Remote Pro IDE relay. The companion owns code-server and revalidates
        // the paired device on every HTTP request and WebSocket upgrade.
        .merge(state.runtime.ide_relay_routes())
        // A2A server (Agent2Agent, a2a-protocol.org) — external agents drive
        // cognia over JSON-RPC. Same baseline-chat trust model as ACP: reaches
        // `claude_*` commands through `remote_execution`, so a device access
        // token plus DPoP proof suffices.
        .route("/a2a", post(a2a::a2a_rpc_handler))
        .layer(from_fn(super::host_routes::admission))
        .layer(from_fn_with_state(
            state.clone(),
            super::api::require_device_access,
        ));

    let owner_routes = Router::new()
        .route("/api/devices", get(super::api::devices_handler))
        .route(
            "/api/devices/{device_id}",
            delete(super::api::revoke_device_handler),
        )
        .route(
            "/api/devices/{device_id}/suspend",
            post(super::api::suspend_device_handler),
        )
        .route(
            "/api/devices/{device_id}/resume",
            post(super::api::resume_device_handler),
        )
        .route(
            "/api/devices/{device_id}/forget",
            post(super::api::forget_device_handler),
        )
        .route(
            "/api/devices/{device_id}/capabilities",
            put(super::api::replace_device_capabilities_handler),
        )
        .route("/api/invitations", post(super::api::invitation_handler))
        .route(
            "/api/worker-enrollments",
            post(super::api::worker_enrollment_handler),
        )
        .route(
            "/api/policies",
            get(super::api::policies_handler).post(super::api::create_policy_handler),
        )
        .layer(from_fn(super::host_routes::admission))
        .layer(from_fn_with_state(
            state.clone(),
            super::api::require_owner_access,
        ));

    // Loopback/service-token traffic is deliberately isolated from the device
    // plane. It retains its service-principal authentication while sharing the
    // same command execution authority.
    let internal_routes = Router::new()
        .route("/internal/bridge", any(ws_bridge::ws_bridge_handler))
        .route("/internal/persons", get(super::person_partition::list_handler))
        .route("/internal/persons/purge", post(super::person_partition::purge_handler))
        .route("/internal/org-credentials/{operation}", post(super::org_policy::credentials_handler))
        .route("/internal/org-agents/{operation}", post(super::org_policy::agents_handler))
        .route("/internal/org-usage/{operation}", post(super::org_policy::org_usage_handler))
        .route("/internal/events", any(ws::internal_ws_handler))
        .route(
            "/internal/_rpc/{name}",
            post(super::api::internal_rpc_handler),
        )
        .route(
            "/internal/operations/{operation_id}",
            get(super::api::internal_operation_handler),
        )
        .route(
            "/internal/catalog",
            get(super::catalog::internal_catalog_handler),
        )
        // Two layers, and both are load-bearing. `DefaultBodyLimit` raises the
        // extractor's own 2 MiB default so an agent-sized body reaches the
        // handler at all; `RequestBodyLimitLayer` is what actually refuses,
        // short-circuiting on `content-length` with a bare 413 that the
        // outermost layer renders as `payload_too_large`. A body that declares
        // no length is caught by the wrapper instead, and lands in
        // `json_rejection_problem`'s unreadable-body arm.
        .layer(axum::extract::DefaultBodyLimit::max(
            INTERNAL_BODY_LIMIT_BYTES,
        ))
        .layer(RequestBodyLimitLayer::new(INTERNAL_BODY_LIMIT_BYTES))
        .layer(from_fn(super::host_routes::admission))
        .layer(from_fn_with_state(
            state.clone(),
            middleware::require_service_jwt,
        ))
        .layer(from_fn(harden_internal_response));

    let operator_admin_routes = Router::new()
        .route("/operator/lark/admin", post(lark_entry::admin_handler))
        .route(
            "/operator/lark/admin/{request_id}",
            get(lark_entry::admin_poll_handler),
        )
        .layer(from_fn(super::host_routes::operator_admission))
        .layer(from_fn(middleware::require_loopback_operator));

    // Lark dual-entry public surface (plan 2026-07-24) — cloned handle so the
    // headless-only nest below can outlive the `with_state` move.
    let lark_entry_state = state.clone();

    let mut router = Router::new()
        .merge(unmetered_public_routes)
        .merge(operator_routes)
        .merge(workflow_app_routes)
        .merge(dify_compat_routes)
        .merge(operator_admin_routes)
        .merge(super::api::router())
        .route("/ws/events", any(ws::ws_handler))
        // ACP upgrades redeem a path-bound, single-use socket ticket. The
        // ticket identity and capability snapshot are passed into the shared
        // remote execution authority by the protocol adapter.
        .route("/ws/acp", any(acp::acp_handler))
        .merge(device_routes)
        .merge(owner_routes)
        // Browser stream upgrades authenticate with a 60-second, single-use
        // ticket obtained through the protected route above. Long-lived JWTs
        // are deliberately never placed in the WebSocket URL.
        .route(
            "/ws/browser/{session_id}",
            any(super::browser_gateway::browser_ws_handler),
        )
        // Terminal upgrades use the same single-use-ticket pattern as the
        // browser stream, so a bearer access token never enters the URL.
        .route("/ws/terminal", any(ws_terminal::ws_terminal_handler))
        // Remote desktop viewers (ADR-0234): a ticket bound to one
        // session's path, redeemed once, then the session's own owner check.
        .route(
            "/ws/remote-desktop/{session_id}",
            any(super::ws_remote_desktop::ws_remote_desktop_handler),
        )
        .route("/ws/worker", any(ws_worker::ws_worker_handler))
        // The Browser Companion's device socket (ADR-0228 §5): single-use
        // ticket, bound to the extension origin like every browser request.
        .route(
            "/ws/browser-companion",
            any(ws_browser_companion::ws_browser_companion_handler),
        )
        .with_state(state.clone());

    // Fleet ingress (`/api/fleet/*`) — its own auth tier: loopback-source
    // + shared fleet token (see `fleet::routes`). Neither Companion device auth (hook
    // scripts have no pairing) nor pre-auth rate limit (events fire on every
    // tool call and are already token-gated). Merged after `with_state`
    // because the fleet router is stateless (process-global runtime).
    // Fleet hooks have machine-local auth but no tenant/person admission.
    // Explicitly dormant on multi-tenant Hosts until they enter dispatch.
    if mode == super::deployment::DeploymentMode::SingleUser {
        router = router.merge(cognia_fleet::routes::router());
    }

    // Public connector webhook ingress (ADR-0059 / R12) — headless only.
    // Deliberately OUTSIDE the JWT middleware: webhook auth is the platform
    // HMAC/signature + replay guard inside `connectors::axum_app`. It still
    // sits inside the pre-auth per-source-IP rate limit and (below) the body
    // cap; webhook deliveries are metered on the ingress bucket, the rest on
    // the authentication one. Events publish onto the EventBus → `/ws/events` → the brain's
    // connector runtime, retiring the cloudflared-tunnel requirement for
    // cloud installs. Nested after `with_state` because the connectors
    // router carries its own (already-resolved) `ConnectorsState`.
    let headless = super::runtime::headless();
    // Connector/Lark ingress is authenticated by its own protocol, but it
    // can trigger Host work without a tenant-aware execution admission.
    if let Some(services) = headless.as_deref().filter(|_| mode == super::deployment::DeploymentMode::SingleUser) {
        let emitter: std::sync::Arc<dyn cognia_connectors::axum_app::EventEmitter> =
            std::sync::Arc::new(crate::connector_events::ConnectorEventEmitter(
                services.event_bus(),
            ));
        let connectors_router =
            cognia_connectors::axum_app::build_router(services.connectors(), emitter)
                .layer(from_fn(middleware::connector_ingress_rate_limit));
        router = router.nest("/connectors", connectors_router);

        // Lark dual-entry surface (plan 2026-07-24 P3): web SSO, entry-token
        // resolution, and intent polling. Public by design (SSO happens before
        // any token exists) but headless-only and rate-limited; tokens are
        // HS256 over the companion secret, and the app secret never leaves
        // the Rust process (code exchange happens in `lark_entry.rs`).
        let lark_router = crate::lark_entry::router(lark_entry_state)
            .layer(from_fn(middleware::lark_entry_rate_limit));
        router = router.nest("/integrations/lark", lark_router);

        let mcp_oauth_router = services
            .mcp_oauth_routes()
            .with_state(state.clone())
            .layer(from_fn(middleware::pre_auth_rate_limit));
        router = router.nest("/integrations/mcp", mcp_oauth_router);
    }

    // Body-size limit applied to all routes (incl. the ingress — Lark/Slack
    // webhook bodies fit comfortably under 64 KiB). JWT payloads are tiny;
    // the generous limit leaves room for future multipart (M4.6 push-token).
    let router = router
        .layer(from_fn(limit_public_request_body))
        .layer(from_fn(reject_mutations_while_draining));
    // Agent requests include assembled system context and tool schemas. The
    // service-only plane needs a larger bounded body than public webhooks.
    let router = router.merge(
        internal_routes
            .layer(from_fn(reject_mutations_while_draining))
            .with_state(state.clone()),
    );
    let router = router.merge(
        dify_upload_routes
            .layer(RequestBodyLimitLayer::new(
                WORKFLOW_APP_UPLOAD_BODY_LIMIT_BYTES,
            ))
            .layer(from_fn(reject_mutations_while_draining))
            .with_state(state.clone()),
    );
    let router = router.merge(
        workflow_app_large_routes
            .layer(RequestBodyLimitLayer::new(
                WORKFLOW_APP_UPLOAD_BODY_LIMIT_BYTES,
            ))
            .layer(from_fn(reject_mutations_while_draining))
            .with_state(state.clone()),
    );
    let Some(services) = headless else {
        return router
            .layer(from_fn_with_state(mode, super::host_routes::boundary))
            .layer(from_fn_with_state(
                origin_policy,
                super::web_origin::enforce,
            ))
            .layer(from_fn(problem_for_bare_errors))
            .layer(from_fn(observe_http_rpc_ingress));
    };
    // Raw broker content deliberately sits outside the default JSON/webhook
    // body limit. It has its own 64 MiB cap and requires the same loopback-only
    // service principal as the other Headless routes.
    let content_router = services
        .ide_content_routes()
        .layer(RequestBodyLimitLayer::new(64 * 1024 * 1024))
        .layer(from_fn(super::host_routes::admission))
        .layer(from_fn_with_state(
            state.clone(),
            middleware::require_service_jwt,
        ))
        .layer(from_fn(reject_mutations_while_draining))
        .with_state(state);
    router
        .merge(content_router)
        .layer(from_fn_with_state(mode, super::host_routes::boundary))
        .layer(from_fn_with_state(
            origin_policy,
            super::web_origin::enforce,
        ))
        .layer(from_fn(problem_for_bare_errors))
        .layer(from_fn(observe_http_rpc_ingress))
}

/// The largest bare error body this layer will read to use as `detail`.
/// Axum's own rejections are one line. Anything bigger is not a rejection.
const BARE_ERROR_DETAIL_LIMIT_BYTES: usize = 64 * 1024;

/// The outermost layer (ADR-0175): every failure leaves the server as a
/// problem document.
///
/// The handlers and middleware in this module already answer with one, but
/// the framework has its own refusals that never reach a handler: the body
/// limit's 413, a 405 from a route that exists for another method, a 415 for
/// a body without `content-type`, a 404 for a path no route matches. Those
/// arrive here as plain text, and a client that has been promised one shape
/// would be back to reading the status. This layer rewrites them, keeping
/// every header the framework set (`allow`, `retry-after`) and the framework's
/// line as the `detail`. Answers that already carry JSON are left alone.
async fn problem_for_bare_errors(request: Request, next: Next) -> Response {
    let response = next.run(request).await;
    let status = response.status();
    if !status.is_client_error() && !status.is_server_error() {
        return response;
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.starts_with("application/json")
        || content_type.starts_with(cognia_problem::CONTENT_TYPE)
    {
        return response;
    }
    let (parts, body) = response.into_parts();
    let detail = match axum::body::to_bytes(body, BARE_ERROR_DETAIL_LIMIT_BYTES).await {
        Ok(bytes) => String::from_utf8_lossy(&bytes).trim().to_string(),
        Err(_) => String::new(),
    };
    let detail = if detail.is_empty() {
        cognia_problem::title_for_status(status.as_u16()).to_string()
    } else {
        detail
    };
    let retry_after = parts
        .headers
        .get(header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    let mut problem = cognia_problem::Problem::with_status(status, bare_error_code(status), detail)
        .retryable(matches!(
            status,
            StatusCode::TOO_MANY_REQUESTS
                | StatusCode::REQUEST_TIMEOUT
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT
        ));
    if let Some(secs) = retry_after {
        problem = problem.with_detail_field("retryAfterSeconds", secs);
    }
    let mut rewritten = problem.into_response();
    for (name, value) in parts.headers.iter() {
        if name != header::CONTENT_TYPE && name != header::CONTENT_LENGTH {
            rewritten.headers_mut().insert(name.clone(), value.clone());
        }
    }
    rewritten
}

/// The code a framework refusal carries. Handlers state their own codes; this
/// table covers only the statuses the framework raises on its own.
fn bare_error_code(status: StatusCode) -> String {
    match status {
        StatusCode::BAD_REQUEST => "malformed_request".to_string(),
        StatusCode::UNAUTHORIZED => "unauthorized".to_string(),
        StatusCode::FORBIDDEN => "forbidden".to_string(),
        StatusCode::NOT_FOUND => "not_found".to_string(),
        StatusCode::METHOD_NOT_ALLOWED => "method_not_allowed".to_string(),
        StatusCode::PAYLOAD_TOO_LARGE => "payload_too_large".to_string(),
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "unsupported_media_type".to_string(),
        StatusCode::UNPROCESSABLE_ENTITY => "validation_failed".to_string(),
        StatusCode::TOO_MANY_REQUESTS => "rate_limited".to_string(),
        StatusCode::INTERNAL_SERVER_ERROR => "internal_error".to_string(),
        StatusCode::SERVICE_UNAVAILABLE => "service_unavailable".to_string(),
        other => format!("http_{}", other.as_u16()),
    }
}

async fn reject_mutations_while_draining(request: Request, next: Next) -> Response {
    let mutating = !matches!(
        request.method(),
        &Method::GET | &Method::HEAD | &Method::OPTIONS
    );
    let path = request.uri().path();
    let maintenance = path == "/operator/maintenance/backups";
    // RPC endpoints use HTTP POST even for read-only commands. Consult
    // the command manifest so read-only RPCs (both Brain callbacks over
    // `/internal/_rpc/{cmd}` and paired device reads over `/api/_rpc/{cmd}`)
    // are never blocked as mutations while `pause_writes()` is active.
    let rpc_read_only = path
        .strip_prefix("/internal/_rpc/")
        .or_else(|| path.strip_prefix("/api/_rpc/"))
        .and_then(super::command_manifest::descriptor)
        .is_some_and(|d| d.operation == super::command_manifest::CommandOperation::Read);
    if !mutating || maintenance || rpc_read_only {
        return next.run(request).await;
    }
    let active = match try_acquire_mutation_guard() {
        Ok(guard) => guard,
        Err(problem) => return problem.into_response(),
    };
    let response = next.run(request).await;
    drop(active);
    response
}

/// The answer to a mutation while the server drains (ADR-0175). Retryable,
/// with the wait stated in the document so it also becomes `retry-after`.
fn draining_problem() -> cognia_problem::Problem {
    cognia_problem::Problem::with_status(
        StatusCode::SERVICE_UNAVAILABLE,
        "server_draining",
        "server is draining",
    )
    .retryable(true)
    .with_detail_field("retryAfterSeconds", 300)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{tls, CompanionState};
    use parking_lot::RwLock;
    use std::sync::Arc;
    use tempfile::TempDir;

    const SECRET: &[u8] = b"test-secret-32-bytes-exactly____";
    const ACCOUNT_ID: &str = "local_acct_a";
    static SERVER_LIFECYCLE_TEST_LOCK: once_cell::sync::Lazy<tokio::sync::Mutex<()>> =
        once_cell::sync::Lazy::new(|| tokio::sync::Mutex::new(()));

    struct DrainingReset;

    impl Drop for DrainingReset {
        fn drop(&mut self) {
            set_draining_for_test(false);
        }
    }

    #[tokio::test]
    async fn drain_middleware_admits_read_only_api_rpc_and_rejects_write_api_rpc() {
        use axum::routing::post;
        use tower::ServiceExt as _;

        let _lifecycle = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _draining = DrainingReset;
        set_draining_for_test(true);

        let router = Router::new()
            .route("/api/_rpc/{name}", post(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn(reject_mutations_while_draining));

        let read_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/_rpc/sync_pull")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            read_resp.status(),
            StatusCode::OK,
            "read-only /api/_rpc/{{name}} must bypass write drain"
        );

        let write_resp = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/_rpc/agent_send")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            write_resp.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "mutating /api/_rpc/{{name}} must fail with 503 server_draining"
        );
    }

    #[tokio::test]
    async fn security_store_retention_runs_at_startup_periodically_and_stops_with_server() {
        use crate::security_store::{self, IdempotencyDecision, SecurityStore};

        let _lifecycle = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _store_guard = security_store::test_guard();
        let _draining = DrainingReset;
        let store = SecurityStore::in_memory().unwrap();
        security_store::install_security_store(Some(store.clone()));
        struct StoreReset;
        impl Drop for StoreReset {
            fn drop(&mut self) {
                security_store::install_security_store(None);
            }
        }
        let _reset = StoreReset;
        let complete = |key: &str| {
            let IdempotencyDecision::Started { operation_id } = store
                .begin_idempotent_operation("tenant-a", "device-a", "host-a", key, "hash", 100)
                .unwrap()
            else {
                panic!("expected a new operation")
            };
            store
                .complete_idempotent_operation("tenant-a", "device-a", key, "{}", true, 101)
                .unwrap();
            operation_id
        };
        async fn wait_for_removal(store: &SecurityStore, operation_id: &str) {
            tokio::time::timeout(Duration::from_secs(5), async {
                while store
                    .operation("tenant-a", "device-a", operation_id)
                    .unwrap()
                    .is_some()
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("server must sweep completed receipts");
        }

        let first = complete("before-start");
        let dir = TempDir::new().unwrap();
        let tls = tls::ensure_certificate(dir.path()).unwrap();
        let mut handle = spawn_server(0, true, tls, test_state()).await.unwrap();
        wait_for_removal(&store, &first).await;

        let second = complete("after-start");
        tokio::time::pause();
        tokio::time::advance(SECURITY_STORE_MAINTENANCE_INTERVAL).await;
        tokio::time::resume();
        wait_for_removal(&store, &second).await;

        handle.shutdown.send(()).unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            handle.terminated.wait_for(|done| *done),
        )
        .await
        .unwrap()
        .unwrap();
        let after_shutdown = complete("after-shutdown");
        tokio::time::pause();
        tokio::time::advance(SECURITY_STORE_MAINTENANCE_INTERVAL * 2).await;
        tokio::time::resume();
        assert!(store
            .operation("tenant-a", "device-a", &after_shutdown)
            .unwrap()
            .is_some());
    }

    /// The peer address the make-service inserts for every real connection.
    ///
    /// `middleware::pre_auth_rate_limit` extracts `ConnectInfo` BY VALUE, so a
    /// `oneshot` request without it is rejected by the extractor with 500
    /// before routing happens at all. In a test asserting a route is ABSENT
    /// that reads as the opposite of the truth — 500 says "matched and broke",
    /// 404 says "no such route" — which is how four route tests went red
    /// without any route changing.
    fn test_peer() -> axum::extract::ConnectInfo<std::net::SocketAddr> {
        axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 34567)))
    }

    fn test_state() -> SharedState {
        use crate::{deny_list::DenyList, event_bus::EventBus, idempotency::IdempotencyCache};
        Arc::new(CompanionState {
            secret: RwLock::new(SECRET.to_vec()),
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

    /// Build the desktop topology while excluding concurrent tests that
    /// temporarily install process-global headless services.
    async fn build_desktop_router() -> (tokio::sync::MutexGuard<'static, ()>, Router) {
        let guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();
        (guard, build_router(test_state()))
    }

    /// Generate a fresh TLS cert in a tempdir for tests. Returns the tempdir
    /// so the caller keeps it alive for the duration of the test.
    fn test_tls() -> (TempDir, TlsMaterial) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let mat = tls::ensure_certificate(tmp.path()).expect("ensure_certificate");
        (tmp, mat)
    }

    fn insecure_client() -> reqwest::Client {
        // `.no_proxy()` so the loopback HTTPS request goes straight to the
        // in-process listener rather than through any ambient system proxy.
        reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .build()
            .expect("reqwest client")
    }

    #[tokio::test]
    async fn cloudflare_tunnel_cannot_use_loopback_operator_routes() {
        use tower::ServiceExt as _;

        let (_guard, router) = build_desktop_router().await;
        let local = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/metrics")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(local.status(), StatusCode::OK);

        for (method, path) in [
            ("GET", "/metrics"),
            ("POST", "/operator/maintenance/backups"),
            ("POST", "/operator/maintenance/rotate-key"),
            ("POST", "/operator/lark/admin"),
            ("GET", "/operator/lark/admin/test-request"),
        ] {
            let response = router
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .method(method)
                        .uri(path)
                        .extension(test_peer())
                        .header("CF-Connecting-IP", "198.51.100.201")
                        .header("CF-Ray", "test-ray-SJC")
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
        }
    }

    async fn shutdown_and_wait(mut handle: ServerHandle) {
        let _ = handle.shutdown.send(());
        if !*handle.terminated.borrow() {
            let _ = handle.terminated.changed().await;
        }
        set_draining_for_test(false);
    }

    // ── Smoke: spawn + immediate shutdown ────────────────────────────────

    #[tokio::test]
    async fn spawn_and_shutdown_loopback() {
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _topology_guard = crate::ws_bridge::test_support::lock_slot().await;
        let state = test_state();
        let (_tmp, tls_mat) = test_tls();
        let handle = spawn_server(0, true, tls_mat, state)
            .await
            .expect("spawn on ephemeral port");
        assert!(handle.bound_port > 0);
        // Graceful shutdown must not hang.
        shutdown_and_wait(handle).await;
    }

    #[tokio::test]
    async fn spawn_and_shutdown_unspecified() {
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _topology_guard = crate::ws_bridge::test_support::lock_slot().await;
        let state = test_state();
        let (_tmp, tls_mat) = test_tls();
        let handle = spawn_server(0, false, tls_mat, state)
            .await
            .expect("spawn on ephemeral port");
        assert!(handle.bound_port > 0);
        shutdown_and_wait(handle).await;
    }

    // ── HTTPS smoke via reqwest with cert pinning bypass ──────────────────

    #[tokio::test]
    async fn challenge_fails_closed_without_security_store_after_spawn() {
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _topology_guard = crate::ws_bridge::test_support::lock_slot().await;
        // The 503 depends on no store being installed. Hold the store test lock
        // so a parallel test cannot install one while this request runs.
        let _security = crate::security_store::test_guard();
        crate::security_store::install_security_store(None);
        let state = test_state();
        let (_tmp, tls_mat) = test_tls();
        let handle = spawn_server(0, true, tls_mat, state).await.expect("spawn");

        let url = format!(
            "https://127.0.0.1:{}/api/auth/device/challenge",
            handle.bound_port
        );
        let client = insecure_client();
        let resp = client
            .post(&url)
            .json(&serde_json::json!({ "accountId": ACCOUNT_ID }))
            .send()
            .await
            .expect("POST /api/auth/device/challenge over HTTPS");
        assert_eq!(resp.status().as_u16(), 503);

        shutdown_and_wait(handle).await;
    }

    #[tokio::test]
    async fn https_rejects_plain_http_clients() {
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _topology_guard = crate::ws_bridge::test_support::lock_slot().await;
        // Verify the listener is actually HTTPS — a plain HTTP request must fail.
        let state = test_state();
        let (_tmp, tls_mat) = test_tls();
        let handle = spawn_server(0, true, tls_mat, state).await.expect("spawn");

        let url = format!(
            "http://127.0.0.1:{}/api/auth/device/challenge",
            handle.bound_port
        );
        // `.no_proxy()` is essential: the default reqwest client honours the
        // ambient `HTTP_PROXY`/`http_proxy` env, and a system proxy would
        // intercept this plaintext request and answer 502 instead of letting
        // it hit (and be rejected by) the TLS listener — making the test
        // depend on the developer's proxy configuration. We want a direct,
        // proxy-free connection so the handshake mismatch is what fails.
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("reqwest client");
        let result = client
            .post(&url)
            .timeout(Duration::from_secs(2))
            .send()
            .await;
        assert!(
            result.is_err(),
            "plain HTTP must not succeed against HTTPS listener"
        );

        shutdown_and_wait(handle).await;
    }

    /// ADR-0235 §4: a dev-tunnel forward reaches the ingress listener from
    /// `127.0.0.1` with no Cloudflare header. Over a real socket, every
    /// loopback privilege must still be refused, while the same requests on
    /// a local listener keep them.
    #[tokio::test]
    async fn tunnel_ingress_listener_grants_no_loopback_privilege() {
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let _topology_guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();
        // No TLS listener runs here, so nothing installed the provider the
        // client's builder resolves.
        crate::ensure_crypto_provider();
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("reqwest client");

        let ingress = spawn_tunnel_ingress_listener(0, test_state())
            .await
            .expect("spawn ingress on an ephemeral port");
        let base = format!("http://127.0.0.1:{}", ingress.bound_port);

        let metrics = client
            .get(format!("{base}/metrics"))
            .send()
            .await
            .expect("GET /metrics");
        assert_eq!(metrics.status(), StatusCode::FORBIDDEN);

        let (service_jwt, _) =
            crate::jwt::issue_service_jwt(SECRET, ACCOUNT_ID).expect("service token");
        let internal = client
            .post(format!("{base}/internal/_rpc/claude_sidecar_status"))
            .bearer_auth(&service_jwt)
            .json(&serde_json::json!({}))
            .send()
            .await
            .expect("POST /internal/_rpc");
        assert_eq!(internal.status(), StatusCode::UNAUTHORIZED);
        let body: serde_json::Value = internal.json().await.expect("problem body");
        assert_eq!(body["code"], "service_token_remote");

        // The pre-auth limiter has no loopback exemption here.
        let mut saw_429 = false;
        for _ in 0..10 {
            let response = client
                .post(format!("{base}/api/auth/device/challenge"))
                .json(&serde_json::json!({ "accountId": ACCOUNT_ID }))
                .send()
                .await
                .expect("POST /api/auth/device/challenge");
            if response.status() == StatusCode::TOO_MANY_REQUESTS {
                saw_429 = true;
                break;
            }
        }
        assert!(saw_429, "tunnel ingress must be rate-limited");
        shutdown_and_wait(ingress).await;

        // The browser listener is plaintext on loopback too, and keeps the
        // operator route: the difference is the listener's tag alone.
        let browser = spawn_browser_listener(
            0,
            test_state(),
            crate::web_origin::WebOriginPolicy::from_env(),
        )
        .await
        .expect("spawn browser listener");
        let local_metrics = client
            .get(format!("http://127.0.0.1:{}/metrics", browser.bound_port))
            .send()
            .await
            .expect("GET /metrics on the browser listener");
        assert_eq!(local_metrics.status(), StatusCode::OK);
        shutdown_and_wait(browser).await;
    }

    #[test]
    fn only_the_tunnel_ingress_plane_is_classified_as_tunnel_ingress() {
        use cognia_companion_security::request_origin::ListenerKind;
        assert_eq!(TransportPlane::Tls.listener_kind(), ListenerKind::Local);
        assert_eq!(
            TransportPlane::Plaintext.listener_kind(),
            ListenerKind::Local
        );
        assert_eq!(
            TransportPlane::TunnelIngress.listener_kind(),
            ListenerKind::TunnelIngress
        );
    }

    #[tokio::test]
    async fn multi_tenant_mode_does_not_mount_legacy_pairing_routes() {
        use tower::ServiceExt as _;

        let _guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();

        let router = build_router_for_mode(
            test_state(),
            crate::deployment::DeploymentMode::MultiTenant,
            super::super::web_origin::WebOriginPolicy::default(),
        );
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri("/api/auth/pair/issue")
            .body(axum::body::Body::from("{}"))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34567,
            ))));

        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn released_terminal_ticket_route_is_removed() {
        use tower::ServiceExt as _;

        let _guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();

        let response = build_router_for_mode(
            test_state(),
            crate::deployment::DeploymentMode::SingleUser,
            super::super::web_origin::WebOriginPolicy::default(),
        )
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/v1/terminal/socket-ticket")
                .extension(test_peer())
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn canonical_routes_are_unversioned_and_versioned_aliases_are_absent() {
        use tower::ServiceExt as _;

        // `build_router` conditionally mounts headless-only services from a
        // process-global slot. Hold the shared slot lock and select the
        // desktop topology this contract pins, or a concurrent headless-route
        // test can attach service-auth middleware to an otherwise absent path.
        let _guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();

        async fn status(path: &str, method: &str) -> StatusCode {
            let mut request = axum::http::Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .body(axum::body::Body::from("{}"))
                .unwrap();
            request.extensions_mut().insert(axum::extract::ConnectInfo(
                std::net::SocketAddr::from(([127, 0, 0, 1], 34567)),
            ));
            build_router(test_state())
                .oneshot(request)
                .await
                .unwrap()
                .status()
        }

        for (path, method) in [
            ("/healthz", "GET"),
            ("/api/auth/device/challenge", "POST"),
            ("/api/_rpc/claude_sidecar_status", "POST"),
            ("/ws/events", "GET"),
        ] {
            assert_ne!(status(path, method).await, StatusCode::NOT_FOUND, "{path}");
        }

        for (path, method) in [
            ("/api/v1/healthz", "GET"),
            ("/api/v1/auth/pair/issue", "POST"),
            ("/api/v1/_rpc/claude_sidecar_status", "POST"),
            ("/api/v1/terminal/socket-ticket", "POST"),
            ("/api/v2/auth/device/challenge", "POST"),
            ("/api/v2/_rpc/claude_sidecar_status", "POST"),
            ("/ws/v1/events", "GET"),
            ("/ws/v1/terminal", "GET"),
            ("/ws/v2/events", "GET"),
        ] {
            assert_eq!(status(path, method).await, StatusCode::NOT_FOUND, "{path}");
        }
    }

    #[tokio::test]
    async fn internal_rpc_rejects_device_scoped_jwt_even_from_loopback() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        let jwt = crate::jwt::issue_scoped_jwt_for_test(SECRET, "device", "device-a", ACCOUNT_ID)
            .expect("device-scoped token");
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri("/internal/_rpc/claude_sidecar_status")
            .header("authorization", format!("Bearer {jwt}"))
            .header("content-type", "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34567,
            ))));

        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response.headers().get(header::CACHE_CONTROL),
            Some(&HeaderValue::from_static("no-store"))
        );
        assert_eq!(
            response.headers().get(header::REFERRER_POLICY),
            Some(&HeaderValue::from_static("no-referrer"))
        );
        let contract = crate::command_manifest::headless_contract().expect("embedded contract");
        assert_eq!(
            response
                .headers()
                .get("x-cognia-headless-catalog-hash")
                .and_then(|value| value.to_str().ok()),
            Some(contract.catalog_hash())
        );
        // One version for the whole contract (ADR-0175): the header carries the
        // number the manifest declares, not a private schema counter.
        let contract_version = crate::command_manifest::CONTRACT_VERSION.to_string();
        assert_eq!(
            response
                .headers()
                .get("x-cognia-headless-contract-version")
                .and_then(|value| value.to_str().ok()),
            Some(contract_version.as_str())
        );
    }

    #[tokio::test]
    async fn legacy_terminal_websocket_route_is_removed() {
        use tower::ServiceExt as _;

        let _guard = crate::ws_bridge::test_support::lock_slot().await;
        crate::runtime::test_support::clear_headless();

        let response = build_router(test_state())
            .oneshot(
                axum::http::Request::builder()
                    .uri("/ws/v1/terminal")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn session_media_routes_require_device_authentication() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        for path in [format!("/api/sessions/s1/media/{}", "a".repeat(64))] {
            let mut request = axum::http::Request::builder()
                .uri(path)
                .body(axum::body::Body::empty())
                .unwrap();
            request.extensions_mut().insert(axum::extract::ConnectInfo(
                std::net::SocketAddr::from(([127, 0, 0, 1], 34567)),
            ));
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), axum::http::StatusCode::UNAUTHORIZED);
        }
    }

    /// ADR-0059 F4/R12: the public `/connectors` ingress mounts only on
    /// headless installs; on desktop the route does not exist.
    #[tokio::test]
    async fn connectors_ingress_mounts_only_when_headless() {
        use tower::ServiceExt as _;
        // The headless-services slot is process-global; serialize with the
        // other global-slot tests.
        let _guard = crate::ws_bridge::test_support::lock_slot().await;

        crate::runtime::test_support::clear_headless();
        let router = build_router(test_state());
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/connectors/health")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        // No ingress on desktop: `/connectors/*` is never nested, so the path
        // matches no route and hits axum's default fallback → 404. The
        // load-bearing half of the assertion is "not 200"; 404 (route absent)
        // is the correct signal that the ingress isn't mounted. Genuinely
        // protected routes (acp/a2a/whoami) still return 401 via their JWT
        // layer — see `acp_route_requires_socket_ticket`.
        assert_eq!(resp.status().as_u16(), 404, "desktop has no ingress");

        crate::runtime::test_support::install_fake_headless();
        let router = build_router(test_state());
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/connectors/health")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200, "headless mounts the ingress");

        // Deterministic rejection shape for an unregistered adapter — what
        // the tier-2 smoke asserts against.
        let router = build_router(test_state());
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/connectors/webhook/telegram/ghost")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 404, "unregistered adapter → 404");

        // The headless-only routes the server contributes (the MCP OAuth
        // callback, the IDE content broker) are pinned beside them in
        // `headless::tests`, against the real handlers.
        crate::runtime::test_support::clear_headless();
    }

    /// `/ws/acp` accepts only the canonical single-use socket ticket.
    #[tokio::test]
    async fn acp_route_requires_socket_ticket() {
        use tower::ServiceExt as _;
        let (_topology_guard, router) = build_desktop_router().await;
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/ws/acp")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 400, "missing ticket query → 400");
    }

    /// `/a2a` sits in the protected block: without a DPoP-bound device access
    /// token the middleware rejects the request before the handler runs.
    #[tokio::test]
    async fn a2a_route_requires_dpop_device_access() {
        use tower::ServiceExt as _;
        let (_topology_guard, router) = build_desktop_router().await;
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/a2a")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 401, "no token → 401");
    }

    #[tokio::test]
    async fn workflow_api_routes_are_protected_and_unversioned() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/workflow-deployments/deployment-1/runs")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(r#"{\"input\":{}}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn workflow_app_mcp_route_requires_an_application_key() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri("/api/apps/review/mcp")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(
                r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
            ))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34567,
            ))));
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn dify_file_upload_route_requires_an_application_key() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        let boundary = "cognia-test-boundary";
        let body = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"user\"\r\n\r\ncustomer\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"photo.png\"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--{boundary}--\r\n"
        );
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri("/v1/files/upload")
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(axum::body::Body::from(body))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34568,
            ))));
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn workflow_batch_create_has_large_body_lane_but_still_requires_session() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        let csv = format!("topic\r\n{}", "a".repeat(70 * 1024));
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri("/api/apps/review/batches")
            .header("content-type", "application/json")
            .header("idempotency-key", "batch-1")
            .body(axum::body::Body::from(
                serde_json::json!({ "csv": csv }).to_string(),
            ))
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34569,
            ))));
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn workflow_human_input_routes_require_an_application_session() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;

        let mut request = axum::http::Request::builder()
            .uri("/api/apps/review/human-input")
            .body(axum::body::Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                34570,
            ))));
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn browser_socket_uses_only_the_unversioned_path() {
        use tower::ServiceExt as _;

        let (_topology_guard, router) = build_desktop_router().await;
        let canonical = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/ws/browser/session-1")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_ne!(canonical.status(), StatusCode::NOT_FOUND);

        let legacy = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/ws/v1/browser/session-1")
                    .extension(test_peer())
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(legacy.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a2a_agent_card_is_public() {
        use tower::ServiceExt as _;
        let (_topology_guard, router) = build_desktop_router().await;
        let resp = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/.well-known/agent-card.json")
                    .header("host", "example.com:7890")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200, "agent card is public");
    }

    #[tokio::test]
    async fn draining_rejects_new_mutations_but_keeps_probes_available() {
        use tower::ServiceExt as _;
        let _lifecycle_guard = SERVER_LIFECYCLE_TEST_LOCK.lock().await;
        let (_topology_guard, router) = build_desktop_router().await;
        set_draining_for_test(true);
        let _reset = DrainingReset;
        let mutation = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/auth/device/challenge")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mutation.status(), StatusCode::SERVICE_UNAVAILABLE);

        let live = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/livez")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(live.status(), StatusCode::OK);
    }

    #[test]
    fn body_limit_is_64_kib() {
        assert_eq!(BODY_LIMIT_BYTES, 64 * 1024);
    }

    #[tokio::test]
    async fn public_agent_send_body_budget_accepts_turns_and_bounds_other_routes() {
        use tower::ServiceExt as _;
        let router = Router::new()
            .route(
                "/api/_rpc/{name}",
                post(|axum::Json(_): axum::Json<serde_json::Value>| async { StatusCode::OK }),
            )
            .layer(from_fn(limit_public_request_body));

        for (command, bytes, expected) in [
            ("agent_send", 3 * 1024 * 1024, StatusCode::OK),
            (
                "agent_send",
                INTERNAL_BODY_LIMIT_BYTES + 1,
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            ("external_agent_run_turn", 3 * 1024 * 1024, StatusCode::OK),
            (
                "external_agent_run_turn",
                INTERNAL_BODY_LIMIT_BYTES + 1,
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            ("twin_source_create", 3 * 1024 * 1024, StatusCode::OK),
            (
                "twin_source_create",
                INTERNAL_BODY_LIMIT_BYTES + 1,
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            ("claude_send", 70 * 1024, StatusCode::PAYLOAD_TOO_LARGE),
            ("write_text_file", 70 * 1024, StatusCode::PAYLOAD_TOO_LARGE),
            ("agent_send_extra", 70 * 1024, StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let payload = serde_json::json!({ "prompt": "x".repeat(bytes) }).to_string();
            for with_length in [true, false] {
                let mut request = axum::http::Request::builder()
                    .method("POST")
                    .uri(format!("/api/_rpc/{command}"))
                    .header("content-type", "application/json");
                if with_length {
                    request = request.header("content-length", payload.len());
                }
                let response = router
                    .clone()
                    .oneshot(
                        request
                            .body(axum::body::Body::from(payload.clone()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    response.status(),
                    expected,
                    "{command}, content-length={with_length}"
                );
            }
        }
    }

    #[tokio::test]
    async fn transfer_body_budget_accepts_negotiated_chunks_and_bounds_other_routes() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use tower::ServiceExt as _;
        let router = Router::new()
            .route(
                "/api/_rpc/{name}",
                post(|axum::Json(_): axum::Json<serde_json::Value>| async { StatusCode::OK }),
            )
            .layer(from_fn(limit_public_request_body));
        let body = serde_json::json!({
            "handleId": "019a1234-1234-7123-8123-0123456789ab",
            "offset": 0,
            "dataBase64": STANDARD.encode(vec![7_u8; 65_536]),
            "chunkHash": "0".repeat(64),
        })
        .to_string();
        assert!(body.len() > BODY_LIMIT_BYTES);
        let upload = serde_json::json!({
            "uploadId": "upl_019a1234-1234-7123-8123-0123456789ab",
            "offset": 10_000_000,
            "dataBase64": STANDARD.encode(vec![7_u8; 256 * 1024]),
        })
        .to_string();
        for (command, payload, expected) in [
            (
                "session_attachment_upload_chunk",
                upload.clone(),
                StatusCode::OK,
            ),
            ("files_library_upload_chunk", upload.clone(), StatusCode::OK),
            (
                "session_attachment_upload_init",
                upload,
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            (
                "session_attachment_upload_chunk",
                "x".repeat(REMOTE_UPLOAD_CHUNK_BODY_LIMIT_BYTES + 1),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            (
                "task_resource_upload_write_chunk",
                body.clone(),
                StatusCode::OK,
            ),
            (
                "code_snapshot_upload_write_chunk",
                body.clone(),
                StatusCode::OK,
            ),
            ("write_text_file", body.clone(), StatusCode::PAYLOAD_TOO_LARGE),
            ("browser_context_submit", body, StatusCode::OK),
            (
                "browser_context_submit",
                format!("\"{}\"", "x".repeat(400 * 1024)),
                StatusCode::OK,
            ),
            (
                "browser_context_submit",
                "x".repeat(BROWSER_CONTEXT_SUBMIT_BODY_LIMIT_BYTES + 1),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            (
                "task_resource_upload_write_chunk",
                "x".repeat(128 * 1024 + 1),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
        ] {
            for with_length in [true, false] {
                let mut request = axum::http::Request::builder()
                    .method("POST")
                    .uri(format!("/api/_rpc/{command}"))
                    .header("content-type", "application/json");
                if with_length {
                    request = request.header("content-length", payload.len());
                }
                let response = router
                    .clone()
                    .oneshot(
                        request
                            .body(axum::body::Body::from(payload.clone()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    response.status(),
                    expected,
                    "{command}, content-length={with_length}"
                );
            }
        }
    }

    /// The largest image the staging route takes passes the budget in front of
    /// it, and the webhooks beside it keep the small one.
    #[tokio::test]
    async fn the_connector_ingress_admits_an_app_avatar_and_bounds_webhooks() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use cognia_connectors::state::{ConnectorsState, MAX_STAGED_AVATAR_BYTES};
        use tower::ServiceExt as _;
        struct Silent;
        impl cognia_connectors::axum_app::EventEmitter for Silent {
            fn emit(&self, _topic: &str, _payload: serde_json::Value) {}
        }
        let connectors = ConnectorsState::new();
        let token = connectors.inner.lock().staging_token.clone();
        let router = Router::new()
            .nest(
                "/connectors",
                cognia_connectors::axum_app::build_router(connectors, std::sync::Arc::new(Silent)),
            )
            .layer(from_fn(limit_public_request_body));
        let image = serde_json::json!({
            "bytesB64": STANDARD.encode(vec![7_u8; MAX_STAGED_AVATAR_BYTES]),
            "contentType": "image/png",
        })
        .to_string();
        for (path, expected) in [
            ("/connectors/internal/lark/app-avatar", StatusCode::OK),
            ("/connectors/webhook/telegram/any", StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let request = axum::http::Request::builder()
                .method("POST")
                .uri(path)
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .header("content-length", image.len())
                .body(axum::body::Body::from(image.clone()))
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), expected, "{path}");
        }
    }

    #[tokio::test]
    async fn internal_rpc_accepts_agent_sized_bodies_but_keeps_a_bounded_limit() {
        use tower::ServiceExt as _;
        let (_guard, router) = build_desktop_router().await;
        let (jwt, _) = crate::jwt::issue_service_jwt(SECRET, ACCOUNT_ID).unwrap();
        for (bytes, too_large) in [(3 * 1024 * 1024, false), (17 * 1024 * 1024, true)] {
            let body = serde_json::json!({ "unexpected": "x".repeat(bytes) }).to_string();
            let mut request = axum::http::Request::builder()
                .method("POST")
                .uri("/internal/_rpc/claude_sidecar_status")
                .header("authorization", format!("Bearer {jwt}"))
                .header("content-type", "application/json")
                .header("content-length", body.len())
                .body(axum::body::Body::from(body))
                .unwrap();
            request.extensions_mut().insert(axum::extract::ConnectInfo(
                std::net::SocketAddr::from(([127, 0, 0, 1], 34567)),
            ));
            let response = router.clone().oneshot(request).await.unwrap();
            if too_large {
                assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
            } else {
                // The desktop test topology has no headless command host;
                // reaching that 503 proves JSON extraction accepted the body.
                assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            }
        }
    }

    #[tokio::test]
    async fn p6a_org_aliases_require_service_tokens_and_reach_canonical_mode_refusal() {
        use tower::ServiceExt as _;
        let (_guard, router) = build_desktop_router().await;
        let (service, _) = crate::jwt::issue_service_jwt(SECRET, ACCOUNT_ID).unwrap();
        let device = crate::jwt::issue_scoped_jwt_for_test(SECRET, "device", "p6a-device", ACCOUNT_ID).unwrap();
        for path in ["/internal/org-credentials/list", "/internal/org-credentials/set", "/internal/org-credentials/delete", "/internal/org-agents/get", "/internal/org-agents/set"] {
            for (token, expected) in [(&device, StatusCode::UNAUTHORIZED), (&service, StatusCode::CONFLICT)] {
                let request = axum::http::Request::builder().method("POST").uri(path)
                    .extension(test_peer()).header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(r#"{"orgId":"org_p6a_router"}"#)).unwrap();
                let response = router.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), expected, "{path}");
                if expected == StatusCode::CONFLICT {
                    let body = axum::body::to_bytes(response.into_body(), 65536).await.unwrap();
                    let problem: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(problem["code"], "org_scope_unavailable");
                }
            }
        }
    }

    /// The draining answer is the one problem document, and the wait it
    /// states is what the client reads from `retry-after`.
    #[tokio::test]
    async fn draining_answers_a_retryable_problem_with_the_wait_in_both_places() {
        let response = draining_problem().into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            cognia_problem::CONTENT_TYPE
        );
        assert_eq!(response.headers()[header::RETRY_AFTER], "300");
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "server_draining");
        assert_eq!(body["retryable"], true);
        assert_eq!(body["details"]["retryAfterSeconds"], 300);
    }

    #[test]
    fn bare_error_codes_are_snake_case_and_cover_the_framework_statuses() {
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::NOT_FOUND,
            StatusCode::METHOD_NOT_ALLOWED,
            StatusCode::PAYLOAD_TOO_LARGE,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            StatusCode::UNPROCESSABLE_ENTITY,
        ] {
            let code = bare_error_code(status);
            assert!(!code.starts_with("http_"), "{status} needs a named code");
            assert!(code.chars().all(|c| c.is_ascii_lowercase() || c == '_'));
        }
        assert_eq!(bare_error_code(StatusCode::IM_A_TEAPOT), "http_418");
    }

    #[tokio::test]
    async fn outermost_http_rpc_ingress_skips_options_and_observes_pre_auth_rejections() {
        use tower::ServiceExt;
        let count_for = |status_class: &str| -> u64 {
            let text = crate::metrics::render_prometheus();
            let prefix = format!(
                "cognia_http_rpc_ingress_duration_seconds_count{{plane=\"public\",status_class=\"{status_class}\"}}"
            );
            text.lines()
                .find_map(|line| line.strip_prefix(&prefix)?.trim().parse().ok())
                .unwrap_or(0)
        };
        let policy = crate::web_origin::WebOriginPolicy::from_env_and_config(
            &crate::browser_access::BrowserAccessConfig {
                enabled: true,
                port: 4319,
                allowed_origins: vec!["http://localhost:3000".into()],
            },
        );
        let router = build_router_with_origin_policy(test_state(), policy);

        let before_2xx = count_for("2xx");
        let before_403 = count_for("403");
        let before_401 = count_for("401");

        // 1. CORS OPTIONS preflight must be skipped by ingress RPC histogram.
        let options_req = axum::http::Request::builder()
            .method(axum::http::Method::OPTIONS)
            .uri("/api/_rpc/session_list")
            .header(header::ORIGIN, "http://localhost:3000")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                "authorization, dpop, traceparent",
            )
            .body(axum::body::Body::empty())
            .unwrap();
        let options_res = router.clone().oneshot(options_req).await.unwrap();
        assert_eq!(options_res.status(), StatusCode::NO_CONTENT);
        assert_eq!(count_for("2xx"), before_2xx);

        // 2. Disallowed-origin POST refused by outermost web_origin::enforce MUST be timed (403).
        let forbidden_req = axum::http::Request::builder()
            .method(axum::http::Method::POST)
            .uri("/api/_rpc/session_list")
            .header(header::ORIGIN, "https://evil.example")
            .header(header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap();
        let forbidden_res = router.clone().oneshot(forbidden_req).await.unwrap();
        assert_eq!(forbidden_res.status(), StatusCode::FORBIDDEN);
        assert!(count_for("403") > before_403);

        // 3. Unauthenticated POST refused by require_device_access MUST be timed (401).
        let unauth_req = axum::http::Request::builder()
            .method(axum::http::Method::POST)
            .uri("/api/_rpc/session_list")
            .header(header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from("{}"))
            .unwrap();
        let unauth_res = router.oneshot(unauth_req).await.unwrap();
        assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);
        assert!(count_for("401") > before_401);
    }

    #[tokio::test]
    async fn shared_mutation_guard_blocks_and_drains_non_http_writes_during_pause() {
        // Transport-agnostic RPCs (WebRTC/relay/A2A/ACP) acquire the same
        // mutation guard as HTTP middleware so `pause_writes()` waits for them
        // to finish and refuses new mutations until the pause drops.
        let guard = try_acquire_mutation_guard().expect("accepts writes before pause");
        assert!(active_mutations() >= 1);

        let pause_task = tokio::spawn(async { pause_writes().await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !is_accepting_writes(),
            "pause_writes immediately blocks new mutations"
        );
        let refused = try_acquire_mutation_guard()
            .err()
            .expect("new non-HTTP mutation must be rejected while paused");
        assert_eq!(refused.code, "server_draining");
        assert_eq!(refused.status_code(), StatusCode::SERVICE_UNAVAILABLE);

        // Dropping the in-flight guard allows `pause_writes()` to finish.
        drop(guard);
        let write_pause = pause_task.await.unwrap().expect("pause completes once drained");
        assert!(try_acquire_mutation_guard().is_err());
        drop(write_pause);
        assert!(is_accepting_writes());
        let after = try_acquire_mutation_guard().expect("accepts writes after pause drops");
        drop(after);
    }

    /// The drained state stays with the test that set it, and a guard that
    /// ends on another thread still releases the barrier it was taken from.
    #[test]
    fn a_draining_test_never_refuses_the_writes_of_a_test_beside_it() {
        let guard = try_acquire_mutation_guard().expect("accepts writes before draining");
        let _reset = DrainingReset;
        set_draining_for_test(true);
        assert!(try_acquire_mutation_guard().is_err());

        std::thread::spawn(move || {
            assert!(!is_draining());
            assert!(try_acquire_mutation_guard().is_ok());
            drop(guard);
        })
        .join()
        .unwrap();
        assert!(is_draining());
        assert_eq!(active_mutations(), 0);
    }
}
