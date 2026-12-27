//! Networking foundation shared across cognia subsystem crates (ADR-0067).
//!
//! - [`proxy_config`] — the process-wide outbound proxy state (`current()` /
//!   `set_current()`), the reqwest/env-var/WSS plumbing around it, and local
//!   proxy-client detection. `app_lib` keeps a facade module so existing
//!   `crate::proxy_config::…` call sites (and the app-side `proxy_*` command
//!   shells) are unchanged.
//! - [`http_client`] — the rate-limited, proxy-aware request/response client
//!   behind `connectors_http_request` and the plugin `network:fetch` bridge.
//! - [`http_download`] — streaming download to a file with an incremental
//!   SHA-256 and a hard byte ceiling, shared by the code-server tarball fetch
//!   (`src-tauri`) and the Open VSX `.vsix` fetch (`cognia-plugin-runtime`).
//! - [`ndjson_stream`] — streaming NDJSON POST that reports each parsed line as
//!   it arrives. Backs the Ollama `/api/pull` progress command, the one call
//!   the buffered `proxy_http_request` escape hatch cannot serve.
//! - [`sse_stream`] — streaming `text/event-stream` GET that reports each frame
//!   as it arrives. Backs the Ops Controller live-event command (ADR-0059): an
//!   SSE body never completes, so the buffered `proxy_http_request` escape
//!   hatch delivers nothing at all rather than merely delivering it late.
//! - [`outbound_pii`] — fail-closed PII detection for text crossing native
//!   network boundaries.
//! - [`net_meter`] — interface byte counters and a connection-reusing HTTP
//!   latency probe for the desktop status bar's network readout.
//! - [`listeners`] — listening TCP sockets of this machine with the process that
//!   owns them, for dev-server discovery and persistent processes.
//! - [`loopback_http`] — one plain HTTP request to a port on this machine, for
//!   health checks of persistent processes.
//! - [`egress`] — pure allowlist/destination checks and the never-exceptable
//!   cloud metadata endpoints, shared by every egress filter.

pub mod egress;
pub mod guarded_http;
pub mod held_ports;
pub mod http_client;
pub mod http_download;
pub mod inbound_policy;
mod line_framer;
pub mod listeners;
pub mod loopback_http;
pub mod ndjson_stream;
pub mod net_meter;
mod net_system;
pub mod oauth_exchange;
pub mod outbound_pii;
pub mod pinned_http;
pub mod proxy_config;
pub mod request_cancellation;
pub mod sse_stream;
